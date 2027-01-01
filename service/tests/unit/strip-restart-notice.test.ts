import { expect, it } from "vitest";
import { stripRestartNotice } from "../../src/acp-proxy/strip-restart-notice";

const SYSTEM_PREFIX =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n";
const SYSTEM_SUFFIX = "\n</SYSTEM_MESSAGE>";

const TEMPLATE_SUBAGENTS =
  "[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.";
const TEMPLATE_TASKS_ONLY =
  "[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically and may report back on their own. Please resume your work and restart tasks as needed.";

function systemNotice(
  body = TEMPLATE_SUBAGENTS,
  envelope = "[Message] timestamp=2026-12-16T15:05:52Z sender=system priority=MESSAGE_PRIORITY_LOW content=",
): string {
  return `${SYSTEM_PREFIX}${envelope}${body}${SYSTEM_SUFFIX}`;
}

function noticeContent(body = TEMPLATE_SUBAGENTS, envelope?: string) {
  return { role: "user", parts: [{ text: systemNotice(body, envelope) }] };
}

function userRequest(text: string) {
  return { role: "user", parts: [{ text: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }] };
}

function modelReply(text: string, extraPart?: Record<string, unknown>) {
  return { role: "model", parts: [{ text, ...extraPart }] };
}

function escapeGoHtml(json: string): string {
  return json.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
}

it("returns the exact original Buffer reference on ASCII fast-path miss", () => {
  const buf = Buffer.from(
    JSON.stringify({
      model: "gemini-4-neon-high",
      request: {
        contents: [userRequest("hello world"), modelReply("hi there")],
      },
    }),
  );
  expect(stripRestartNotice(buf)).toBe(buf);
});

it("strips single and multi-stacked restart notices for both official templates and preserves exact prefix bytes across turns", () => {
  const u1 = userRequest("Run the check suite");
  const m1 = modelReply("All green.");
  const u2 = userRequest("Now summarize the diff");
  const n1 = noticeContent(TEMPLATE_SUBAGENTS);
  const n2 = noticeContent(
    TEMPLATE_TASKS_ONLY,
    "[Message] timestamp=2026-12-16T16:10:00.123456Z sender=system priority=MESSAGE_PRIORITY_LOW content=",
  );
  const n3 = noticeContent(
    TEMPLATE_SUBAGENTS,
    "[Message] sender=system priority=MESSAGE_PRIORITY_LOW content=",
  );
  const n4 = noticeContent(TEMPLATE_TASKS_ONLY, "");

  // Turn 1: single notice after user request
  const turn1Dirty = Buffer.from(
    JSON.stringify({
      model: "gemini-4-neon-high",
      request: { contents: [u1, n1] },
    }),
  );
  const turn1Clean = Buffer.from(
    JSON.stringify({
      model: "gemini-4-neon-high",
      request: { contents: [u1] },
    }),
  );
  const turn1Stripped = stripRestartNotice(turn1Dirty);
  expect(turn1Stripped.equals(turn1Clean)).toBe(true);

  // Turn 2: multi-stacked notices (before and after user turns, mixing both templates)
  const turn2Dirty = Buffer.from(
    JSON.stringify({
      model: "gemini-4-neon-high",
      request: { contents: [n3, u1, n1, n2, m1, u2, n4, n1] },
    }),
  );
  const turn2Clean = Buffer.from(
    JSON.stringify({
      model: "gemini-4-neon-high",
      request: { contents: [u1, m1, u2] },
    }),
  );
  const turn2Stripped = stripRestartNotice(turn2Dirty);
  expect(turn2Stripped.equals(turn2Clean)).toBe(true);

  // Prompt prefix cache invariant: bytes through u1 match identically across turns.
  const u1PrefixLen = turn1Clean.indexOf(Buffer.from("]}"));
  expect(
    turn2Stripped.subarray(0, u1PrefixLen).equals(turn1Stripped.subarray(0, u1PrefixLen)),
  ).toBe(true);
});

it("preserves pretty-printed whitespace, key ordering, Go \\u003c/\\u003e escapes, and multimodal inlineData + thoughtSignature bit-for-bit", () => {
  const inlineData = Buffer.from("fake-png-bytes-\u0000\u00ff-hello").toString("base64");
  const thoughtSig = "Er0BCsABAXLI2ny/" + "A".repeat(256) + "==";
  const userElem =
    "{\n" +
    '      "parts": [\n' +
    `        {"inlineData": {"mimeType": "image/png", "data": "${inlineData}"}},\n` +
    '        {"text": "\\u003cUSER_REQUEST\\u003e\\n中文 & emoji 🚀\\n\\u003c/USER_REQUEST\\u003e"}\n' +
    "      ],\n" +
    '      "role": "user"\n' +
    "    }";
  const noticeElem = escapeGoHtml(JSON.stringify(noticeContent(TEMPLATE_SUBAGENTS)));
  const modelElem =
    "{\n" +
    '      "role": "model",\n' +
    '      "parts": [\n' +
    `        {"thought": true, "text": "thinking...", "thoughtSignature": "${thoughtSig}"},\n` +
    '        {"text": "Done \\u0026 verified."}\n' +
    "      ]\n" +
    "    }";

  const dirty = Buffer.from(
    "{\n" +
      '  "project": "p-1",\n' +
      '  "request": {\n' +
      '    "contents": [\n' +
      `      ${userElem},\n` +
      `      ${noticeElem},\n` +
      `      ${modelElem}\n` +
      "    ],\n" +
      '    "generationConfig": {"temperature": 0.25, "maxOutputTokens": 4096}\n' +
      "  },\n" +
      '  "model": "gemini-4-neon-high"\n' +
      "}\n",
  );
  const expected = Buffer.from(
    "{\n" +
      '  "project": "p-1",\n' +
      '  "request": {\n' +
      '    "contents": [\n' +
      `      ${userElem},\n` +
      `      ${modelElem}\n` +
      "    ],\n" +
      '    "generationConfig": {"temperature": 0.25, "maxOutputTokens": 4096}\n' +
      "  },\n" +
      '  "model": "gemini-4-neon-high"\n' +
      "}\n",
  );

  const stripped = stripRestartNotice(dirty);
  expect(stripped.equals(expected)).toBe(true);
  // Confirm untouched Go escapes and multimodal fields were not re-serialized.
  expect(stripped.includes(Buffer.from("\\u003cUSER_REQUEST\\u003e"))).toBe(true);
  expect(stripped.includes(Buffer.from("\\u0026"))).toBe(true);
  expect(stripped.includes(Buffer.from(inlineData))).toBe(true);
  expect(stripped.includes(Buffer.from(thoughtSig))).toBe(true);

  // Unicode-escaped keys/roles are matched directly without parsing non-candidate slices.
  const escapedEnvelope = Buffer.from(
    `{"\\u0072equest":{"\\u0063ontents":[{"\\u0072ole":"\\u0075ser","parts":[{"text":"<USER_REQUEST>\\nhi\\n</USER_REQUEST>"}]},${noticeElem}]}}`,
  );
  const escapedExpected = Buffer.from(
    `{"\\u0072equest":{"\\u0063ontents":[{"\\u0072ole":"\\u0075ser","parts":[{"text":"<USER_REQUEST>\\nhi\\n</USER_REQUEST>"}]}]}}`,
  );
  expect(stripRestartNotice(escapedEnvelope).equals(escapedExpected)).toBe(true);
});

it("strips a restart notice adjacent to a functionResponse user element while keeping functionResponse untouched", () => {
  const fnResponse = {
    role: "user",
    parts: [
      {
        functionResponse: {
          name: "read_file",
          response: { output: systemNotice(TEMPLATE_SUBAGENTS) },
        },
      },
    ],
  };
  const dirty = Buffer.from(
    JSON.stringify({
      request: {
        contents: [modelReply("calling tool"), fnResponse, noticeContent(TEMPLATE_SUBAGENTS)],
      },
    }),
  );
  const expected = Buffer.from(
    JSON.stringify({
      request: {
        contents: [modelReply("calling tool"), fnResponse],
      },
    }),
  );
  expect(stripRestartNotice(dirty).equals(expected)).toBe(true);
});

it("does not strip counterexamples: user-pasted notice, model quote, functionResponse, non-adjacent notices, multi-part, extra keys, or non-system sender", () => {
  const verbatim520 = systemNotice(TEMPLATE_SUBAGENTS);
  expect(verbatim520).toHaveLength(520);

  const cases: { name: string; payload: unknown }[] = [
    {
      name: "verbatim 520-char notice pasted inside USER_REQUEST",
      payload: {
        request: {
          contents: [userRequest("earlier"), userRequest(verbatim520), modelReply("noted")],
        },
      },
    },
    {
      name: "model quoting exact 520-char notice",
      payload: {
        request: {
          contents: [
            userRequest("what happened?"),
            { role: "model", parts: [{ text: verbatim520 }] },
          ],
        },
      },
    },
    {
      name: "functionResponse containing exact 520-char notice",
      payload: {
        request: {
          contents: [
            userRequest("check transcript"),
            {
              role: "user",
              parts: [{ functionResponse: { name: "read_file", response: { text: verbatim520 } } }],
            },
          ],
        },
      },
    },
    {
      name: "standalone single-element user notice",
      payload: {
        request: { contents: [noticeContent(TEMPLATE_SUBAGENTS)] },
      },
    },
    {
      name: "non-adjacent user notice between two model turns",
      payload: {
        request: {
          contents: [modelReply("before"), noticeContent(TEMPLATE_SUBAGENTS), modelReply("after")],
        },
      },
    },
    {
      name: "stacked notices with no surviving user neighbor (alone)",
      payload: {
        request: {
          contents: [noticeContent(TEMPLATE_SUBAGENTS), noticeContent(TEMPLATE_TASKS_ONLY)],
        },
      },
    },
    {
      name: "stacked notices with no surviving user neighbor (between models)",
      payload: {
        request: {
          contents: [
            modelReply("before"),
            noticeContent(TEMPLATE_SUBAGENTS),
            noticeContent(TEMPLATE_TASKS_ONLY),
            modelReply("after"),
          ],
        },
      },
    },
    {
      name: "multi-part Content containing notice",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            { role: "user", parts: [{ text: verbatim520 }, { text: "extra" }] },
          ],
        },
      },
    },
    {
      name: "Content with extra top-level field",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            { role: "user", parts: [{ text: verbatim520 }], metadata: { source: "test" } },
          ],
        },
      },
    },
    {
      name: "Part with extra field alongside text",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            { role: "user", parts: [{ text: verbatim520, thoughtSignature: "sig" }] },
          ],
        },
      },
    },
    {
      name: "non-system sender in Message envelope",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            noticeContent(
              TEMPLATE_SUBAGENTS,
              "[Message] timestamp=2026-12-16T15:05:52Z sender=worker-1 priority=MESSAGE_PRIORITY_LOW content=",
            ),
          ],
        },
      },
    },
    {
      name: "invalid timestamp in Message envelope",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            noticeContent(
              TEMPLATE_SUBAGENTS,
              "[Message] timestamp=garbage sender=system priority=MESSAGE_PRIORITY_LOW content=",
            ),
          ],
        },
      },
    },
    {
      name: "impossible calendar date in Message envelope timestamp",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            noticeContent(
              TEMPLATE_SUBAGENTS,
              "[Message] timestamp=2026-02-30T15:05:52Z sender=system priority=MESSAGE_PRIORITY_LOW content=",
            ),
          ],
        },
      },
    },
    {
      name: "out-of-range time in Message envelope timestamp",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            noticeContent(
              TEMPLATE_SUBAGENTS,
              "[Message] timestamp=2026-12-16T25:61:61Z sender=system priority=MESSAGE_PRIORITY_LOW content=",
            ),
          ],
        },
      },
    },
    {
      name: "out-of-range offset in Message envelope timestamp",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            noticeContent(
              TEMPLATE_SUBAGENTS,
              "[Message] timestamp=2026-12-16T15:05:52+99:99 sender=system priority=MESSAGE_PRIORITY_LOW content=",
            ),
          ],
        },
      },
    },
    {
      name: "unofficial priority in Message envelope",
      payload: {
        request: {
          contents: [
            userRequest("hi"),
            noticeContent(
              TEMPLATE_SUBAGENTS,
              "[Message] timestamp=2026-12-16T15:05:52Z sender=system priority=MESSAGE_PRIORITY_FAKE content=",
            ),
          ],
        },
      },
    },
    {
      name: "altered notice wording with extra trailing text",
      payload: {
        request: {
          contents: [userRequest("hi"), noticeContent(TEMPLATE_SUBAGENTS + " Extra note.")],
        },
      },
    },
  ];

  for (const { name, payload } of cases) {
    const buf = Buffer.from(JSON.stringify(payload));
    expect(stripRestartNotice(buf), name).toBe(buf);
  }
});

it("fails open and returns the original Buffer untouched on malformed or structurally ambiguous JSON", () => {
  const noticeJsonText = JSON.stringify(systemNotice(TEMPLATE_SUBAGENTS));
  const validPair = `${JSON.stringify(userRequest("hi"))},${JSON.stringify(noticeContent(TEMPLATE_SUBAGENTS))}`;
  const badInputs = [
    `{"request":{"contents":[${validPair}]}} trailing`,
    `{"request":{"contents":[${validPair},]}}`,
    `{"request":{"contents":[${validPair}],"broken":[1,2}}`,
    `{"request":{"contents":[${validPair}]},"bad":"\\x20"}`,
    `{"request":{"contents":[${validPair}]},"bad":"line1\nline2"}`,
    `{"request":{"contents":[${validPair}]},"request":{"contents":[]}}`,
    `{"request":{"contents":[${validPair}],"contents":[]}}`,
    `{"request":{"contents":[{"role":"user","role":"model","parts":[{"text":"hi"}]},${JSON.stringify(noticeContent(TEMPLATE_SUBAGENTS))}]}}`,
    `{"request":{"contents":[${JSON.stringify(userRequest("hi"))},{"role":"model","role":"user","parts":[{"text":${noticeJsonText}}]}]}}`,
    `{"request":{"contents":[${JSON.stringify(userRequest("hi"))},{"role":"model","\\u0072ole":"user","parts":[{"text":${noticeJsonText}}]}]}}`,
    `{"request":{"contents":[${JSON.stringify(userRequest("hi"))},{"role":"user","parts":[{"text":"keep"}],"parts":[{"text":${noticeJsonText}}]}]}}`,
    `{"request":{"contents":[${JSON.stringify(userRequest("hi"))},{"role":"user","parts":[{"text":"keep","text":${noticeJsonText}}]}]}}`,
    `[{"request":{"contents":[${validPair}]}}]`,
    `{"request":{"contents":[${validPair}]`,
  ];

  for (const raw of badInputs) {
    const buf = Buffer.from(raw);
    expect(stripRestartNotice(buf), raw).toBe(buf);
  }

  // Invalid raw UTF-8 byte (0xff) anywhere in the payload fails open.
  const invalidUtf8 = Buffer.concat([
    Buffer.from(`{"request":{"contents":[${validPair}]},"bad":"`),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  expect(stripRestartNotice(invalidUtf8)).toBe(invalidUtf8);
});
