import { afterEach, expect, it, onTestFinished } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  captureVoice,
  voiceRequest,
  finishVoiceOnSwitch,
} from "../../src/composer/useVoiceRecorder";
import { selectVoiceVendor } from "../../src/ui/voice";
import "../../src/composer/VoiceBar.css";
import { trimmedHtml } from "../../src/dev/debugSnapshot";
import { initFrame } from "../fakeSocket";
import { agent, message, workspace } from "../helpers/fixtures";
import {
  button,
  cleanupSocketApp,
  emulateTouch,
  get,
  mountSocketApp,
  socketReceiver,
  tapCenter,
} from "../helpers/appBrowserKit";
import { themedViewport } from "../helpers/browser";
import "../../src/styles.css";

afterEach(cleanupSocketApp);

it("separates local voice keys and excludes them from debug HTML across popover toggles", async () => {
  await themedViewport(1280, 800, "light");
  mountSocketApp();
  await button("Voice").click();
  await expect.element(button("DeepSeek")).toHaveAttribute("aria-pressed", "true");
  await button("Gemini").click();
  const key = page.getByLabelText("API key");
  const secret = crypto.randomUUID();
  await key.fill(secret);
  expect(trimmedHtml().includes(secret)).toBe(false);
  await button("Qwen").click();
  await expect.element(key).toHaveValue("");
  await key.fill(crypto.randomUUID());
  await button("Close voice").click();
  await expect.element(button("Voice")).toHaveAttribute("aria-expanded", "false");
  await button("Voice").click();
  await expect.element(button("Qwen")).toHaveAttribute("aria-pressed", "true");
  await button("Gemini").click();
  await expect.element(key).toHaveValue(secret);
  await button("DeepSeek").click();
  await expect.element(key).toBeDisabled();
});

it("encodes a playable draft on room switch, honours the first finish, and releases cancelled or late streams", async () => {
  const ctx = new AudioContext();
  const tone = ctx.createOscillator();
  const open = () => {
    const audio = ctx.createMediaStreamDestination();
    audio.channelCount = 1;
    tone.connect(audio);
    return audio.stream;
  };
  try {
    tone.start();
    const control = new AbortController();
    const stream = open();
    const meters: (readonly number[])[] = [];
    const capture = captureVoice(
      stream,
      control.signal,
      "deepseek",
      (levels) => {
        meters.push(levels);
      },
      () => {},
    );
    await expect
      .poll(() => meters.filter((levels) => levels.some((v) => v > 0)).length)
      .toBeGreaterThanOrEqual(4);
    const onset = meters.find((levels) => levels.some((v) => v > 0))!;
    expect(Math.min(...onset)).toBe(0);
    expect(Math.max(...onset)).toBeLessThan(1);
    finishVoiceOnSwitch({ draftKey: "aside:a", finish: capture.finish }, "main");
    capture.finish("send");
    const clip = (await capture.result)!;
    expect(clip.mode).toBe("draft");
    expect(clip.durationMs).toBeGreaterThan(0);
    expect(stream.active).toBe(false);
    const upload = voiceRequest(
      {
        ...clip,
        draftKey: "a",
        contextWs: "a",
        vendor: "deepseek",
        context: "请看这个 Codex 命令",
      },
      control.signal,
      location.href,
    );
    expect(upload.headers.get("Content-Type")).toBe(clip.blob.type);
    expect(upload.headers.has("X-Voice-Context")).toBe(true);
    const decoded = await ctx.decodeAudioData(await upload.arrayBuffer());
    expect(decoded.duration).toBeGreaterThan(0);

    const second = open();
    const pending = captureVoice(
      second,
      control.signal,
      "deepseek",
      () => {},
      () => {},
    );
    pending.finish("send");
    control.abort();
    await expect(pending.result).rejects.toMatchObject({ name: "AbortError" });
    expect(second.active).toBe(false);

    const late = open();
    expect(() =>
      captureVoice(
        late,
        control.signal,
        "deepseek",
        () => {},
        () => {},
      ),
    ).toThrow();
    expect(late.active).toBe(false);
  } finally {
    tone.stop();
    await ctx.close();
  }
});

it("rejects accidental taps and sustained silence before upload", async () => {
  const ctx = new AudioContext();
  try {
    const silent = () =>
      captureVoice(
        ctx.createMediaStreamDestination().stream,
        new AbortController().signal,
        "deepseek",
        () => {},
        () => {},
      );
    const tap = silent();
    tap.finish("send");
    await expect(tap.result).resolves.toBeNull();
    const empty = silent();
    await new Promise((resolve) => setTimeout(resolve, 768));
    empty.finish("draft");
    await expect(empty.result).resolves.toBeNull();
  } finally {
    await ctx.close();
  }
});

it("keeps the same queue recipient when entering and leaving the selection toolbar", async () => {
  await themedViewport(360, 800, "dark");
  const ws = workspace("room", {
    agents: [
      agent("a", { name: "Lead" }),
      agent("b", { name: "Beta", isDefault: false, busy: true }),
    ],
  });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  socketReceiver(sock).historyPage(ws.id, [message("reply", { agentId: "b", content: "Answer" })]);
  const input = page.getByRole("textbox", { name: /Message .*@ to switch/ });
  await input.fill("explain");
  await button("Selection mode").click();
  await expect.element(button("Review selections (0)")).toBeVisible();
  await page.getByText("Answer", { exact: true }).click();
  await button("Review selections (1)").click();
  await expect.element(button("Switch to Beta")).toBeVisible();
  await button("To Lead").click();
  await button(/Beta$/, page.getByRole("group", { name: "Recipient" })).click();
  expect((input.element() as HTMLTextAreaElement).value).toBe("explain");
  await expect
    .element(button("Queue selections").getByTitle("Beta", { exact: true }))
    .toBeVisible();
  await expect.element(button("Queue")).not.toBeInTheDocument();
  await button("Done").click();
  await expect.element(button("Remove recipient Beta")).toBeVisible();
  await expect.element(button("Queue")).toHaveAttribute("title", "Queue message for Beta");
  await button("Edit selections").click();
  await button("Review selections (1)").click();
  await input.fill("ask @Lead and @Lead ");
  await button("To Lead").click();
  await button(/Beta$/, page.getByRole("group", { name: "Recipient" })).click();
  await expect.element(input).toHaveValue("ask @Beta and @Beta ");
  await button("Queue selections").click();
  await expect.poll(() => sock.frames("send_message")[0]?.target).toBe("b");
});

it("returns from box selection to the same mobile draft in one tap", async () => {
  onTestFinished(() => emulateTouch(false));
  await emulateTouch(true);
  await themedViewport(390, 844, "light");
  const ws = workspace("room", { agents: [agent("a")] });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  socketReceiver(sock).historyPage(ws.id, [message("reply", { agentId: "a", content: "Answer" })]);
  const input = get<HTMLTextAreaElement>(".chat-input");
  await page.elementLocator(input).fill("explain");
  await button("Selection mode").click();
  await expect.element(button("Review selections (0)")).toBeVisible();
  await page.getByText("Answer", { exact: true }).click();
  await expect.element(button("Review selections (1)")).toBeVisible();
  await button("Box selection").click();
  const overlay = page.getByRole("application", { name: "Select a page region" });
  await expect.element(overlay).toBeVisible();
  await tapCenter(button("Type a note").element(), true);
  expect(document.activeElement).toBe(input);
  await expect.element(overlay).not.toBeInTheDocument();
  const toolbar = page.getByRole("region", { name: "Selection toolbar" });
  await expect.element(toolbar).toBeVisible();
  await expect.element(button("Type a note")).toHaveAttribute("aria-pressed", "true");
  await expect.element(button("Voice input")).not.toBeInTheDocument();
  await userEvent.keyboard("{End} b123");
  expect(input.value).toBe("explain b123");
  input.blur();
  await page.getByText("Answer", { exact: true }).click();
  await expect.element(button("Review selections (1)")).toBeVisible();
  await expect.element(button("Type a note")).toHaveAttribute("aria-pressed", "true");
  await button("Adopt").click();
  await expect.element(button("Type a note")).toHaveAttribute("aria-pressed", "false");
  await expect.element(button("Adopt")).toHaveAttribute("aria-pressed", "true");
  expect(input.value).toBe("explain b123");
  await button("Exit selection mode").click();
  await expect.element(page.getByRole("region", { name: "Draft selections" })).toBeVisible();
  expect(sock.frames("send_message")).toHaveLength(0);
  await button("Edit selections").click();
  await expect.element(button("Review selections (1)")).toBeVisible();
  await expect.element(button("Box selection")).toHaveAttribute("aria-pressed", "false");
});

it("routes a typed schedule command through the docked arrow before any picks", async () => {
  await themedViewport(402, 460, "light");
  const ws = workspace("room", { agents: [agent("a")] });
  const { sock } = mountSocketApp(ws.id, initFrame([ws]));
  await button("Selection mode").click();
  await button("Type a note").click();
  await page.elementLocator(get(".chat-input")).fill("/schedule");
  await button("Send selections").click();
  const dialog = page.getByRole("dialog", { name: "Schedule a message" });
  await expect.element(dialog).toBeVisible();
  expect(sock.frames("send_message")).toHaveLength(0);
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(button("Type a note")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("region", { name: "Selection toolbar" }))
    .not.toBeInTheDocument();
});

it("keeps the inline recipient and busy composer controls usable at phone width", async () => {
  await themedViewport(1280, 800, "light");
  const ws = workspace("room", {
    agents: [agent("a"), agent("b", { name: "Perseus", isDefault: false, busy: true })],
    schedules: [
      {
        id: "s",
        workspaceId: "room",
        triggerId: "t",
        text: "follow up",
        status: "missed",
        trigger: { kind: "once", runAt: 2 },
        createdAt: 1,
        createdBy: "user",
      },
      {
        id: "future",
        workspaceId: "room",
        triggerId: "later",
        text: "later",
        status: "scheduled",
        trigger: { kind: "once", runAt: Date.now() + 3600000 },
        createdAt: 1,
        createdBy: "user",
      },
    ],
  });
  mountSocketApp(ws.id, initFrame([ws]));
  const input = get<HTMLTextAreaElement>(".chat-input");
  await userEvent.type(input, "@Per{Tab}hello");
  const chip = button("Remove recipient Perseus");
  await expect.element(chip).toBeVisible();
  await expect.element(chip.getByText("Perseus")).toBeVisible();
  const center = (el: Element) =>
    el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
  expect(Math.abs(center(chip.element()) - center(input))).toBeLessThan(2);
  expect(Number.parseFloat(getComputedStyle(input).textIndent)).toBeGreaterThan(
    chip.element().getBoundingClientRect().width,
  );
  await themedViewport(360, 800, "dark");
  await expect.element(chip.getByText("Perseus")).not.toBeVisible();
  const row = get(".input-row");
  // Mobile puts the full-width textarea + inline @ chip on row 1 and tools on row 2.
  const inputRect = input.getBoundingClientRect();
  const chipRect = chip.element().getBoundingClientRect();
  expect(inputRect.width).toBeGreaterThan(row.clientWidth - 20);
  expect(Math.abs(center(chip.element()) - center(input))).toBeLessThan(2);
  expect(chipRect.left).toBeGreaterThanOrEqual(inputRect.left);
  expect(Number.parseFloat(getComputedStyle(input).textIndent)).toBeGreaterThanOrEqual(
    chipRect.width,
  );
  const tools = [
    get(".btn-pick-toggle"),
    button("Voice input").element(),
    button("1 missed").element(),
    button("Stop Perseus").element(),
    button("Queue").element(),
  ];
  for (const el of tools) {
    expect(el.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(el.getBoundingClientRect().top).toBeGreaterThanOrEqual(inputRect.bottom - 1);
    expect(Math.abs(center(el) - center(tools[0]))).toBeLessThan(2);
  }
  expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  await userEvent.clear(input);
  await expect.element(button("Queue")).toBeDisabled();
  // Locked recipient chip already displays Perseus, so SendAvatar is not duplicated on Queue.
  await expect
    .element(button("Queue").getByTitle("Perseus", { exact: true }))
    .not.toBeInTheDocument();
  await page.elementLocator(input).fill("Review this plan");
  expect(input.value).toBe("Review this plan");
  expect(input.scrollHeight).toBe(input.clientHeight);
  await chip.click();
  await expect.element(button("Send")).toBeEnabled();
  await expect.element(button("Send").getByTitle("Agent", { exact: true })).toBeVisible();
});

it("blurs the active mobile textarea synchronously when tapping Voice input and dismissing an error", async () => {
  onTestFinished(() => emulateTouch(false));
  await emulateTouch(true);
  await themedViewport(390, 844, "light");
  selectVoiceVendor("qwen");
  const ws = workspace("ws-voice-mobile", { agents: [agent("a")] });
  mountSocketApp(ws.id, initFrame([ws]));

  const textarea = get<HTMLTextAreaElement>(".chat-input");
  const mic = page.getByRole("button", { name: "Voice input", exact: true }).element();

  textarea.focus();
  expect(document.activeElement).toBe(textarea);
  let blurredDuringClick = false;
  let refocused = false;
  const onRefocus = () => {
    refocused = true;
  };
  const onDocumentClick = () => {
    blurredDuringClick = document.activeElement !== textarea;
    textarea.addEventListener("focus", onRefocus);
  };
  document.addEventListener("click", onDocumentClick, { once: true });

  await tapCenter(mic, true);
  expect(blurredDuringClick).toBe(true);
  expect(document.activeElement).not.toBe(textarea);

  const dismiss = page.getByRole("button", { name: "Dismiss voice error", exact: true });
  await expect.element(dismiss).toBeVisible();
  expect(document.activeElement).not.toBe(textarea);
  await tapCenter(dismiss.element(), true);
  await expect.element(dismiss).not.toBeInTheDocument();
  expect(refocused).toBe(false);
  expect(document.activeElement).not.toBe(textarea);

  textarea.focus();
  textarea.dispatchEvent(
    new KeyboardEvent("keydown", {
      bubbles: true,
      code: "Semicolon",
      shiftKey: true,
      ctrlKey: true,
    }),
  );
  await expect.element(dismiss).toBeVisible();
  expect(document.activeElement).not.toBe(textarea);
});
