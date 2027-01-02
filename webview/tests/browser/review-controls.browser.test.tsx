import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../src/styles.css";
import { initFrame } from "../fakeSocket";
import {
  button,
  cleanupSocketApp,
  get,
  mountSocketApp,
  socketReceiver,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import { agent, project, workspace } from "../helpers/fixtures";

afterEach(cleanupSocketApp);

const lead = workspace("lead", {
  projectLink: { projectId: "p", role: "lead" },
  agents: [agent("l")],
});
const projectLink = { projectId: "p", role: "worker" } as const;
const worker = workspace("Parser", { projectLink, agents: [agent("w")] });
const reviewer = workspace("Verifier", {
  projectLink,
  name: "Release acceptance and regression verification",
  agents: [agent("r")],
});
const boot = (author: typeof worker) =>
  mountSocketApp(lead.id, initFrame([lead, author, reviewer], { projects: [project("p")] }));

it("leaves the session title readable next to review progress in a narrow sidebar", async () => {
  await themedViewport(1280, 800, "dark");
  localStorage.setItem("sidebarWidth", "252");
  boot({
    ...worker,
    reviewStatus: {
      state: "active",
      mode: "report_challenge",
      round: 1,
      maxRounds: 4,
      reviewerName: reviewer.name,
    },
  });
  expect(get("#workspace-sidebar").offsetWidth).toBe(252);
  const row = get(".task-item:has(.review-tag)");
  expect(get(".task-name-text", row).offsetWidth).toBeGreaterThan(0);
  const badge = get(".review-tag", row);
  expect(badge.textContent).toBe("Review 1/4");
  expect(badge.title).toContain(reviewer.name);
  expect(badge.title).toContain("Acceptance");
  await page.getByText("Parser", { exact: true }).hover();
  await button("Peek Parser").click();
  expect(get(".task-name-text", row).offsetWidth).toBeGreaterThan(0);
});

it("binds a queued assignment in Peek, changes it and releases the held report in Agents", async () => {
  await themedViewport(1280, 800, "light");
  const item = { assignmentId: "work", title: "Parser cleanup", queued: true };
  const { sock } = boot({ ...worker, reviewAssignments: [item] });
  const { receive } = socketReceiver(sock);
  const update = (author: typeof worker) =>
    receive({ type: "workspace_updated", workspace: author });
  const requests: unknown[] = [];
  const fetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
    if (url !== "api/project/review") return fetch(url, init);
    expect(init?.method).toBe("POST");
    if (typeof init?.body !== "string") throw new Error("Expected JSON");
    requests.push(JSON.parse(init.body));
    return Promise.resolve(Response.json({ ok: true }));
  });
  await page.getByText("Parser", { exact: true }).hover();
  await button("Peek Parser").click();
  await button(/Assign reviewer.*Queued.*Parser cleanup/).click();
  const selector = (name: string) => page.getByRole("combobox", { name });
  const choose = async (name: string, option: string) => {
    await selector(name).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  await choose("Reviewer", reviewer.name);
  await button("Save review").click();
  const scope = { projectId: "p", sessionId: worker.id, assignmentId: item.assignmentId };
  const review = { sessionId: reviewer.id, mode: "report_challenge" as const, maxRounds: 4 };
  expect(requests).toEqual([{ ...scope, review }]);
  const bound = { ...worker, reviewAssignments: [{ ...item, review }] };
  update(bound);
  await expect.element(button(/Acceptance.*Queued/)).toBeVisible();
  await button("Close peek parser").click();
  await button("Agents and sessions").click();
  await button("Unfold Parser").click();
  await button(/Acceptance.*Queued/).click();
  await choose("Mode", "Code Blind");
  await expect.element(selector("Max rounds")).toHaveTextContent("2");
  await choose("Max rounds", "3");
  await button("Save review").click();
  const blind = { ...review, mode: "code_blind" as const, maxRounds: 3 };
  expect(requests.at(-1)).toEqual({ ...scope, review: blind });
  update({
    ...worker,
    reviewAssignments: [{ ...item, review: blind, queued: false, round: 1, reportId: "held" }],
    pendingReviewItems: [{ reportId: "previous", taskIds: ["t1"], issueIds: ["12-30#9"] }],
  });
  await expect.element(page.getByText(/Pending Lead review.*t1.*12-30#9/)).toBeVisible();
  await button(/Code Blind.*1\/3.*Parser cleanup/).click();
  await button("Release").click();
  expect(requests.at(-1)).toEqual({ ...scope, reportId: "held", review: null });
});
