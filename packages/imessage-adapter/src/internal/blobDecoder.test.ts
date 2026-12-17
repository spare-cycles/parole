import { buildBinary } from "plist";
import { describe, expect, it } from "vitest";
import { decodeEditHistory } from "./blobDecoder.js";
import { dateToAppleTime } from "./database.js";

const TYPEDSTREAM_HEADER = Buffer.concat([
  Buffer.from([0x04, 0x0b]),
  Buffer.from("streamtyped", "ascii"),
  Buffer.from([0x81, 0xe8, 0x03]),
]);
const PREAMBLE = Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]);

function buildTypedStreamStringBuffer(
  className: "NSString" | "NSMutableString",
  text: string,
): Buffer {
  const textBytes = Buffer.from(text, "utf-8");
  const lengthPrefix =
    textBytes.length < 0x80
      ? Buffer.from([textBytes.length])
      : Buffer.concat([
          Buffer.from([0x81]),
          (() => {
            const b = Buffer.alloc(2);
            b.writeUInt16LE(textBytes.length, 0);
            return b;
          })(),
        ]);
  return Buffer.concat([
    TYPEDSTREAM_HEADER,
    Buffer.from(className, "ascii"),
    PREAMBLE,
    lengthPrefix,
    textBytes,
  ]);
}

function buildEditHistoryBlob(
  entries: Array<{ dSeconds: number; text: string }>,
): Buffer {
  const plistObject = {
    ec: {
      "0": entries.map((e) => ({
        d: e.dSeconds,
        t: buildTypedStreamStringBuffer("NSMutableString", e.text),
      })),
    },
  };
  return Buffer.from(buildBinary(plistObject));
}

describe("decodeEditHistory", () => {
  it("decodes a single historical edit entry", () => {
    const editedAtDate = new Date("2026-07-11T12:00:00.000Z");
    const dSeconds = dateToAppleTime(editedAtDate) / 1_000_000_000;
    const blob = buildEditHistoryBlob([{ dSeconds, text: "original text" }]);

    const entries = decodeEditHistory(blob);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toBe("original text");
    expect(entries[0]?.editedAt.toISOString()).toBe(editedAtDate.toISOString());
  });

  it("decodes multiple historical edits in order, oldest first", () => {
    const t1 = new Date("2026-07-11T10:00:00.000Z");
    const t2 = new Date("2026-07-11T11:00:00.000Z");
    const blob = buildEditHistoryBlob([
      { dSeconds: dateToAppleTime(t1) / 1_000_000_000, text: "first draft" },
      { dSeconds: dateToAppleTime(t2) / 1_000_000_000, text: "second draft" },
    ]);
    const entries = decodeEditHistory(blob);
    expect(entries.map((e) => e.text)).toEqual(["first draft", "second draft"]);
  });

  it("decodes to null text (not a throw) when the typedstream marker is missing", () => {
    const plistObject = {
      ec: { "0": [{ d: 1, t: Buffer.from([0x00, 0x01, 0x02, 0x03]) }] },
    };
    const blob = Buffer.from(buildBinary(plistObject));
    const entries = decodeEditHistory(blob);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.text).toBeNull();
  });

  it("returns an empty array for a blob with no ec key", () => {
    const blob = Buffer.from(buildBinary({ somethingElse: true }));
    expect(decodeEditHistory(blob)).toEqual([]);
  });
});
