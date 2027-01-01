import { isUtf8 } from "node:buffer";

// Delete-First byte-span filter for agy ACP false server-restart SYSTEM_MESSAGE notices.
// Splices only matched request.contents[] elements out of uncompressed JSON buffers so
// untouched bytes (inlineData, thoughtSignature, escapes, whitespace, key order) stay
// bit-for-bit identical for upstream prompt prefix caching.

const ANCHOR_PREFIX = Buffer.from("[Notice] All your ");
const ANCHOR_BODY = Buffer.from("background tasks have been stopped due to ");
const KEY_REQUEST = Buffer.from("request");
const KEY_CONTENTS = Buffer.from("contents");
const KEY_ROLE = Buffer.from("role");
const KEY_PARTS = Buffer.from("parts");
const KEY_TEXT = Buffer.from("text");
const VALUE_USER = Buffer.from("user");

const SYSTEM_MESSAGE_PREFIX =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n";
const SYSTEM_MESSAGE_SUFFIX = "\n</SYSTEM_MESSAGE>";
const MESSAGE_ENVELOPE_RE =
  /^\[Message\] (?:timestamp=(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2})) )?sender=system (?:priority=MESSAGE_PRIORITY_(?:LOW|NORMAL|HIGH|UNSPECIFIED) )?content=/;

const RESTART_NOTICE_BODIES = new Set([
  "[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.",
  "[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically and may report back on their own. Please resume your work and restart tasks as needed.",
]);

// Official notice elements are ~570 bytes compact; cap candidate JSON.parse slices so
// large user messages quoting the notice text are skipped without allocation.
const MAX_CANDIDATE_BYTES = 4096;

interface Span {
  start: number;
  end: number;
}

function skipWs(buf: Buffer, pos: number): number {
  while (pos < buf.length) {
    const b = buf[pos];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos++;
    else break;
  }
  return pos;
}

function hexValue(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  return -1;
}

function skipString(buf: Buffer, pos: number): number {
  if (pos >= buf.length || buf[pos] !== 0x22) return -1;
  pos++;
  while (pos < buf.length) {
    const b = buf[pos];
    if (b === 0x22) return pos + 1;
    if (b === 0x5c) {
      pos++;
      if (pos >= buf.length) return -1;
      const esc = buf[pos];
      if (esc === 0x75) {
        if (pos + 4 >= buf.length) return -1;
        if (
          hexValue(buf[pos + 1]) < 0 ||
          hexValue(buf[pos + 2]) < 0 ||
          hexValue(buf[pos + 3]) < 0 ||
          hexValue(buf[pos + 4]) < 0
        ) {
          return -1;
        }
        pos += 5;
        continue;
      }
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        pos++;
        continue;
      }
      return -1;
    }
    if (b < 0x20) return -1;
    pos++;
  }
  return -1;
}

function skipNumber(buf: Buffer, pos: number): number {
  if (pos < buf.length && buf[pos] === 0x2d) pos++;
  if (pos >= buf.length) return -1;
  if (buf[pos] === 0x30) {
    pos++;
  } else if (buf[pos] >= 0x31 && buf[pos] <= 0x39) {
    pos++;
    while (pos < buf.length && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  } else {
    return -1;
  }
  if (pos < buf.length && buf[pos] === 0x2e) {
    pos++;
    if (pos >= buf.length || buf[pos] < 0x30 || buf[pos] > 0x39) return -1;
    while (pos < buf.length && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  }
  if (pos < buf.length && (buf[pos] === 0x65 || buf[pos] === 0x45)) {
    pos++;
    if (pos < buf.length && (buf[pos] === 0x2b || buf[pos] === 0x2d)) pos++;
    if (pos >= buf.length || buf[pos] < 0x30 || buf[pos] > 0x39) return -1;
    while (pos < buf.length && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  }
  return pos;
}

function matchLiteral(buf: Buffer, pos: number, literal: string): number {
  if (pos + literal.length > buf.length) return -1;
  for (let i = 0; i < literal.length; i++) {
    if (buf[pos + i] !== literal.charCodeAt(i)) return -1;
  }
  return pos + literal.length;
}

function skipScalar(buf: Buffer, pos: number): number {
  const b = buf[pos];
  if (b === 0x22) return skipString(buf, pos);
  if (b === 0x74) return matchLiteral(buf, pos, "true");
  if (b === 0x66) return matchLiteral(buf, pos, "false");
  if (b === 0x6e) return matchLiteral(buf, pos, "null");
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return skipNumber(buf, pos);
  return -1;
}

// Iterative RFC 8259 value scanner so deep nesting cannot overflow the call stack.
function skipValue(buf: Buffer, start: number): number {
  let pos = skipWs(buf, start);
  if (pos >= buf.length) return -1;
  const first = buf[pos];
  if (first !== 0x7b && first !== 0x5b) return skipScalar(buf, pos);

  const stack: number[] = [first === 0x7b ? 0x7d : 0x5d];
  let state: "obj_first" | "obj_key" | "arr_first" | "val" | "after_val" =
    first === 0x7b ? "obj_first" : "arr_first";
  pos++;

  while (stack.length > 0) {
    pos = skipWs(buf, pos);
    if (pos >= buf.length) return -1;
    const b = buf[pos];

    if (state === "obj_first") {
      if (b === 0x7d) {
        pos++;
        stack.pop();
        state = "after_val";
        continue;
      }
      state = "obj_key";
    }

    if (state === "obj_key") {
      if (b !== 0x22) return -1;
      pos = skipString(buf, pos);
      if (pos < 0) return -1;
      pos = skipWs(buf, pos);
      if (pos >= buf.length || buf[pos] !== 0x3a) return -1;
      pos++;
      state = "val";
      continue;
    }

    if (state === "arr_first") {
      if (b === 0x5d) {
        pos++;
        stack.pop();
        state = "after_val";
        continue;
      }
      state = "val";
    }

    if (state === "val") {
      if (b === 0x7b) {
        stack.push(0x7d);
        pos++;
        state = "obj_first";
        continue;
      }
      if (b === 0x5b) {
        stack.push(0x5d);
        pos++;
        state = "arr_first";
        continue;
      }
      pos = skipScalar(buf, pos);
      if (pos < 0) return -1;
      state = "after_val";
      continue;
    }

    // state === "after_val"
    const close = stack[stack.length - 1];
    if (b === close) {
      pos++;
      stack.pop();
      continue;
    }
    if (b === 0x2c) {
      pos++;
      state = close === 0x7d ? "obj_key" : "val";
      continue;
    }
    return -1;
  }

  return pos;
}

// Compare a validated JSON string span directly against an ASCII token without JSON.parse.
function jsonStringEqualsAscii(buf: Buffer, start: number, end: number, expected: Buffer): boolean {
  const inner = buf.subarray(start + 1, end - 1);
  if (inner.indexOf(0x5c) === -1) return inner.equals(expected);
  if (inner.length > expected.length * 6) return false;
  let pos = start + 1;
  const limit = end - 1;
  let matched = 0;
  while (pos < limit) {
    if (matched >= expected.length) return false;
    let ch = buf[pos++];
    if (ch === 0x5c) {
      if (pos >= limit) return false;
      const esc = buf[pos++];
      if (esc === 0x75) {
        if (pos + 4 > limit) return false;
        const h0 = hexValue(buf[pos]);
        const h1 = hexValue(buf[pos + 1]);
        const h2 = hexValue(buf[pos + 2]);
        const h3 = hexValue(buf[pos + 3]);
        if (h0 < 0 || h1 < 0 || h2 < 0 || h3 < 0) return false;
        const code = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
        if (code > 0x7f) return false;
        ch = code;
        pos += 4;
      } else if (esc === 0x22 || esc === 0x5c || esc === 0x2f) {
        ch = esc;
      } else if (esc === 0x62) {
        ch = 0x08;
      } else if (esc === 0x66) {
        ch = 0x0c;
      } else if (esc === 0x6e) {
        ch = 0x0a;
      } else if (esc === 0x72) {
        ch = 0x0d;
      } else if (esc === 0x74) {
        ch = 0x09;
      } else {
        return false;
      }
    }
    if (ch !== expected[matched++]) return false;
  }
  return matched === expected.length;
}

function scanObjectForKey(
  buf: Buffer,
  start: number,
  targetKey: Buffer,
  onTargetValue: (valueStart: number) => number,
): { end: number; found: boolean } | undefined {
  let pos = skipWs(buf, start);
  if (pos >= buf.length || buf[pos] !== 0x7b) return undefined;
  pos = skipWs(buf, pos + 1);
  if (pos >= buf.length) return undefined;
  if (buf[pos] === 0x7d) return { end: pos + 1, found: false };

  let found = false;
  for (;;) {
    if (pos >= buf.length || buf[pos] !== 0x22) return undefined;
    const keyEnd = skipString(buf, pos);
    if (keyEnd < 0) return undefined;
    const isTarget = jsonStringEqualsAscii(buf, pos, keyEnd, targetKey);
    pos = skipWs(buf, keyEnd);
    if (pos >= buf.length || buf[pos] !== 0x3a) return undefined;
    pos = skipWs(buf, pos + 1);
    if (pos >= buf.length) return undefined;

    if (isTarget) {
      // Duplicate target key is structurally ambiguous; fail open.
      if (found) return undefined;
      found = true;
      pos = onTargetValue(pos);
    } else {
      pos = skipValue(buf, pos);
    }
    if (pos < 0) return undefined;

    pos = skipWs(buf, pos);
    if (pos >= buf.length) return undefined;
    if (buf[pos] === 0x7d) return { end: pos + 1, found };
    if (buf[pos] !== 0x2c) return undefined;
    pos = skipWs(buf, pos + 1);
  }
}

function scanArrayElements(
  buf: Buffer,
  start: number,
): { end: number; elements: Span[] } | undefined {
  let pos = skipWs(buf, start);
  if (pos >= buf.length || buf[pos] !== 0x5b) return undefined;
  pos = skipWs(buf, pos + 1);
  if (pos >= buf.length) return undefined;
  if (buf[pos] === 0x5d) return { end: pos + 1, elements: [] };

  const elements: Span[] = [];
  for (;;) {
    const elemStart = pos;
    const elemEnd = skipValue(buf, elemStart);
    if (elemEnd < 0) return undefined;
    elements.push({ start: elemStart, end: elemEnd });

    pos = skipWs(buf, elemEnd);
    if (pos >= buf.length) return undefined;
    if (buf[pos] === 0x5d) return { end: pos + 1, elements };
    if (buf[pos] !== 0x2c) return undefined;
    pos = skipWs(buf, pos + 1);
  }
}

// Verify whether a Content element has a unique top-level role === "user" without parsing large parts.
function isUserRoleElement(buf: Buffer, span: Span): boolean {
  let isUser = false;
  const result = scanObjectForKey(buf, span.start, KEY_ROLE, (valueStart) => {
    if (buf[valueStart] !== 0x22) return -1;
    const valueEnd = skipString(buf, valueStart);
    if (valueEnd < 0) return -1;
    isUser = jsonStringEqualsAscii(buf, valueStart, valueEnd, VALUE_USER);
    return valueEnd;
  });
  return result !== undefined && result.end === span.end && isUser;
}

function hasSingleTextPartShape(buf: Buffer, span: Span): boolean {
  let pos = skipWs(buf, span.start);
  if (pos >= span.end || buf[pos] !== 0x7b) return false;
  pos = skipWs(buf, pos + 1);
  if (pos >= span.end || buf[pos] !== 0x22) return false;
  const keyEnd = skipString(buf, pos);
  if (keyEnd < 0 || keyEnd > span.end || !jsonStringEqualsAscii(buf, pos, keyEnd, KEY_TEXT)) {
    return false;
  }
  pos = skipWs(buf, keyEnd);
  if (pos >= span.end || buf[pos] !== 0x3a) return false;
  pos = skipWs(buf, pos + 1);
  if (pos >= span.end || buf[pos] !== 0x22) return false;
  const valEnd = skipString(buf, pos);
  if (valEnd < 0 || valEnd > span.end) return false;
  pos = skipWs(buf, valEnd);
  return pos < span.end && buf[pos] === 0x7d && pos + 1 === span.end;
}

// Reject duplicate keys (including escaped equivalents) and unexpected fields before JSON.parse.
function hasStrictCandidateShape(buf: Buffer, span: Span): boolean {
  let pos = skipWs(buf, span.start);
  if (pos >= span.end || buf[pos] !== 0x7b) return false;
  pos = skipWs(buf, pos + 1);
  if (pos >= span.end || buf[pos] === 0x7d) return false;

  let seenRole = false;
  let seenParts = false;
  for (;;) {
    if (pos >= span.end || buf[pos] !== 0x22) return false;
    const keyEnd = skipString(buf, pos);
    if (keyEnd < 0 || keyEnd > span.end) return false;
    const isRole = jsonStringEqualsAscii(buf, pos, keyEnd, KEY_ROLE);
    const isParts = !isRole && jsonStringEqualsAscii(buf, pos, keyEnd, KEY_PARTS);
    if ((!isRole && !isParts) || (isRole && seenRole) || (isParts && seenParts)) return false;

    pos = skipWs(buf, keyEnd);
    if (pos >= span.end || buf[pos] !== 0x3a) return false;
    pos = skipWs(buf, pos + 1);
    if (pos >= span.end) return false;

    if (isRole) {
      seenRole = true;
      if (buf[pos] !== 0x22) return false;
      const valEnd = skipString(buf, pos);
      if (valEnd < 0 || valEnd > span.end || !jsonStringEqualsAscii(buf, pos, valEnd, VALUE_USER)) {
        return false;
      }
      pos = valEnd;
    } else {
      seenParts = true;
      const parts = scanArrayElements(buf, pos);
      if (!parts || parts.end > span.end || parts.elements.length !== 1) return false;
      if (!hasSingleTextPartShape(buf, parts.elements[0])) return false;
      pos = parts.end;
    }

    pos = skipWs(buf, pos);
    if (pos >= span.end) return false;
    if (buf[pos] === 0x7d) return pos + 1 === span.end && seenRole && seenParts;
    if (buf[pos] !== 0x2c) return false;
    pos = skipWs(buf, pos + 1);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidEnvelopeTimestamp(match: RegExpExecArray): boolean {
  if (match[1] === undefined) return true;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return false;
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  return true;
}

function isRestartNoticeText(text: string): boolean {
  if (!text.startsWith(SYSTEM_MESSAGE_PREFIX) || !text.endsWith(SYSTEM_MESSAGE_SUFFIX)) {
    return false;
  }
  const inner = text.slice(SYSTEM_MESSAGE_PREFIX.length, -SYSTEM_MESSAGE_SUFFIX.length);
  let content = inner;
  if (inner.startsWith("[Message] ")) {
    const match = MESSAGE_ENVELOPE_RE.exec(inner);
    if (!match || !isValidEnvelopeTimestamp(match)) return false;
    content = inner.slice(match[0].length);
  }
  return RESTART_NOTICE_BODIES.has(content);
}

function isRestartNoticeElement(buf: Buffer, span: Span): boolean {
  const len = span.end - span.start;
  if (len > MAX_CANDIDATE_BYTES || buf[span.start] !== 0x7b) return false;
  const slice = buf.subarray(span.start, span.end);
  if (slice.indexOf(ANCHOR_BODY) === -1 || slice.indexOf(ANCHOR_PREFIX) === -1) return false;
  if (!hasStrictCandidateShape(buf, span)) return false;

  let parsed: unknown;
  try {
    parsed = JSON.parse(slice.toString("utf8"));
  } catch {
    return false;
  }
  if (!isPlainObject(parsed) || parsed.role !== "user") return false;
  if (!Array.isArray(parsed.parts) || parsed.parts.length !== 1) return false;

  const part: unknown = parsed.parts[0];
  if (!isPlainObject(part) || typeof part.text !== "string") return false;

  return isRestartNoticeText(part.text);
}

/**
 * Strip false agy ACP server-restart SYSTEM_MESSAGE elements from an uncompressed
 * CCPA generation JSON buffer. Returns the original Buffer reference untouched on
 * fast-path miss, non-matching content, unsafe removal, or any JSON ambiguity/error.
 */
export function stripRestartNotice(body: Buffer): Buffer {
  // Zero-allocation ASCII fast-path matching both literal "<" and Go "\u003c" JSON.
  if (body.indexOf(ANCHOR_BODY) === -1 || body.indexOf(ANCHOR_PREFIX) === -1) {
    return body;
  }
  if (!isUtf8(body)) return body;

  let elements: Span[] | undefined;
  const root = scanObjectForKey(body, 0, KEY_REQUEST, (requestStart) => {
    const req = scanObjectForKey(body, requestStart, KEY_CONTENTS, (contentsStart) => {
      const array = scanArrayElements(body, contentsStart);
      if (!array) return -1;
      elements = array.elements;
      return array.end;
    });
    return req ? req.end : -1;
  });

  if (!root || skipWs(body, root.end) !== body.length || !elements || elements.length < 2) {
    return body;
  }

  const candidate = new Uint8Array(elements.length);
  let candidateCount = 0;
  for (let i = 0; i < elements.length; i++) {
    if (isRestartNoticeElement(body, elements[i])) {
      candidate[i] = 1;
      candidateCount++;
    }
  }
  if (candidateCount === 0) return body;

  // Strip a maximal contiguous block of notice elements only when it borders a
  // surviving role:"user" element, preserving non-empty contents[] and alternation.
  const remove = new Uint8Array(elements.length);
  let removeCount = 0;
  for (let i = 0; i < elements.length;) {
    if (!candidate[i]) {
      i++;
      continue;
    }
    const blockStart = i;
    while (i < elements.length && candidate[i]) i++;
    const blockEnd = i - 1;
    const hasLeftUser = blockStart > 0 && isUserRoleElement(body, elements[blockStart - 1]);
    const hasRightUser =
      blockEnd + 1 < elements.length && isUserRoleElement(body, elements[blockEnd + 1]);
    if (hasLeftUser || hasRightUser) {
      for (let j = blockStart; j <= blockEnd; j++) {
        remove[j] = 1;
        removeCount++;
      }
    }
  }

  if (removeCount === 0 || removeCount >= elements.length) return body;

  let firstKept = 0;
  while (firstKept < elements.length && remove[firstKept]) firstKept++;

  // Build ordered kept slices by cutting each removed element with its paired comma:
  // elements before firstKept drop their trailing comma; elements after drop their leading comma.
  const kept: Buffer[] = [];
  let cursor = 0;
  let totalLength = 0;
  const pushSlice = (from: number, to: number) => {
    if (to <= from) return;
    kept.push(body.subarray(from, to));
    totalLength += to - from;
  };

  for (let i = 0; i < elements.length; i++) {
    if (!remove[i]) continue;
    const cutStart = i < firstKept ? elements[i].start : elements[i - 1].end;
    const cutEnd = i < firstKept ? elements[i + 1].start : elements[i].end;
    pushSlice(cursor, cutStart);
    cursor = cutEnd;
  }
  pushSlice(cursor, body.length);

  return Buffer.concat(kept, totalLength);
}
