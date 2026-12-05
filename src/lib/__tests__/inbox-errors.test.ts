import { configure, reset, type LogRecord } from "@logtape/logtape";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Context } from "@fedify/fedify";
import type { Db } from "../db";
import { registerInboxListeners } from "../federation";

let onError: (ctx: Context<void>, error: Error) => void = () => {};
const setters = {
  setSharedKeyDispatcher: () => setters,
  on: () => setters,
  onRequestFinished: () => setters,
  onError: (handler: typeof onError) => ((onError = handler), setters),
};
registerInboxListeners({ setInboxListeners: () => setters } as never, {} as Db, ["bot"], new Set());
const ctx = {} as Context<void>;

describe("inbox error logging", () => {
  let records: LogRecord[];

  beforeEach(async () => {
    records = [];
    await configure({
      sinks: { capture: (record) => records.push(record) },
      loggers: [
        { category: ["robot-villas"], sinks: ["capture"], lowestLevel: "debug" },
        { category: ["logtape", "meta"], sinks: [], lowestLevel: "fatal" },
      ],
    });
  });

  afterEach(async () => {
    await reset();
  });

  it("logs activities with an unsupported vocabulary type as a warning", () => {
    onError(ctx, new TypeError("Invalid type: https://www.w3.org/ns/activitystreams#Hashtag"));
    expect(records.map((r) => r.level)).toEqual(["warning"]);
  });

  it("logs other listener errors as errors", () => {
    onError(ctx, new TypeError("Cannot read properties of undefined"));
    onError(ctx, new Error("HTTP 502"));
    expect(records.map((r) => r.level)).toEqual(["error", "error"]);
  });
});
