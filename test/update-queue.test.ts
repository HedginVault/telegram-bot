import { Telegraf } from "telegraf";
import type { Update } from "telegraf/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PENDING, MAX_PENDING_PER_CHAT, createUpdateQueue } from "../src/update-queue";

let nextId = 1;
const user = (id: number) => ({ id, is_bot: false, first_name: "T" });
const chat = (id: number) => ({ id, type: "private" as const, first_name: "T" });
const text = (chatId: number, body: string): Update => ({
  update_id: nextId++,
  message: { message_id: 1, date: 0, chat: chat(chatId), from: user(chatId), text: body },
});
const tap = (chatId: number, data: string): Update => ({
  update_id: nextId++,
  callback_query: { id: "cb", chat_instance: "ci", data, from: user(chatId), message: { message_id: 1, date: 0, chat: chat(chatId), text: "old" } },
});
const bodyOf = (update: Update): string => {
  if ("message" in update && "text" in update.message) return update.message.text;
  if ("callback_query" in update && "data" in update.callback_query) return update.callback_query.data;
  throw new Error("unexpected update");
};
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A queue whose handlers finish only when the test says so. */
function manualQueue() {
  const started: string[] = [];
  const running = new Map<string, () => void>();
  const queue = createUpdateQueue((update) => {
    const body = bodyOf(update);
    started.push(body);
    return new Promise<void>((resolve) => running.set(body, resolve));
  });
  const finish = async (body: string) => {
    const resolve = running.get(body);
    if (!resolve) throw new Error(`${body} is not running`);
    resolve();
    await flush();
  };
  return { queue, started, finish };
}

describe("update queue", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lets Telegraf poll and answer other chats while one handler hangs, and still reports errors to bot.catch", async () => {
    const bot = new Telegraf("123:test");
    bot.botInfo = { id: 1, is_bot: true, first_name: "B", username: "b", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false };
    const batches: Update[][] = [[text(1, "slow")], [text(2, "fails"), text(3, "fast")]];
    let endPolling = () => {};
    vi.spyOn(bot.telegram, "callApi").mockImplementation(async (method, payload) => {
      if (method !== "getUpdates" || !("timeout" in payload)) return true as never;
      const batch = batches.shift();
      if (batch) return batch as never;
      return new Promise<never>((_, reject) => (endPolling = () => reject(Object.assign(new Error("stopped"), { name: "AbortError" }))));
    });
    const handled: string[] = [];
    const caught: string[] = [];
    let release = () => {};
    bot.on("message", async (ctx) => {
      const body = bodyOf(ctx.update);
      if (body === "slow") await new Promise<void>((resolve) => (release = resolve));
      if (body === "fails") throw new Error("boom");
      handled.push(body);
    });
    bot.catch((error, ctx) => void caught.push(`${bodyOf(ctx.update)}: ${error instanceof Error ? error.message : ""}`));
    bot.handleUpdate = createUpdateQueue(bot.handleUpdate.bind(bot)).push;

    const polling = bot.launch();
    await flush();
    const beforeRelease = [...handled];
    release();
    await flush();
    endPolling();
    await polling;

    expect(beforeRelease).toEqual(["fast"]);
    expect(handled).toEqual(["fast", "slow"]);
    expect(caught).toEqual(["fails: boom"]);
  });

  it("runs one chat's updates one at a time, in order, even after a failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log: string[] = [];
    const queue = createUpdateQueue(async (update) => {
      log.push(`${bodyOf(update)} start`);
      await flush();
      log.push(`${bodyOf(update)} end`);
      if (bodyOf(update) === "a") throw new Error("boom");
    });
    await Promise.all([queue.push(text(1, "a")), queue.push(tap(1, "b")), queue.push(text(1, "c"))]);
    await vi.waitFor(() => expect(log).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"]));
  });

  it("drops updates over one chat's limit without holding up other chats", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { queue, started, finish } = manualQueue();
    for (let i = 0; i <= MAX_PENDING_PER_CHAT; i++) await queue.push(text(1, `flood ${i}`));
    await queue.push(text(2, "other"));
    await flush();
    expect(started).toEqual(["flood 0", "other"]);
    expect(warn).toHaveBeenCalledTimes(1);

    for (let i = 0; i < MAX_PENDING_PER_CHAT; i++) await finish(`flood ${i}`);
    await queue.push(text(1, "later"));
    await flush();
    expect(started).not.toContain(`flood ${MAX_PENDING_PER_CHAT}`);
    expect(started.at(-1)).toBe("later");
  });

  it("pauses polling at the overall limit until one update finishes", async () => {
    const { queue, finish } = manualQueue();
    for (let i = 1; i < MAX_PENDING; i++) await queue.push(text(i, `${i}`));
    const accepted = vi.fn();
    void queue.push(text(MAX_PENDING, "last")).then(accepted);
    await flush();
    expect(accepted).not.toHaveBeenCalled();
    await finish("1");
    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it("after stop, finishes running work and queued messages but starts no queued button", async () => {
    const { queue, started, finish } = manualQueue();
    await queue.push(tap(1, "running"));
    await queue.push(tap(1, "confirm"));
    await queue.push(text(1, "pasted key"));
    await flush();
    queue.stop();
    await finish("running");
    expect(started).toEqual(["running", "pasted key"]);
  });
});
