import type { Update } from "telegraf/types";

/** Telegram's largest getUpdates batch: the most handlers that could run at once with plain polling. */
export const MAX_PENDING = 100;
export const MAX_PENDING_PER_CHAT = 20;

const chatIdOf = (update: Update): number | undefined => {
  if ("message" in update) return update.message.chat.id;
  if ("callback_query" in update) return update.callback_query.message?.chat.id;
  // The bot acts on nothing else, so the rest can share one queue.
  return undefined;
};

/**
 * Telegraf fetches new updates only after every handler of the last batch settles, so one slow chat holds up
 * all others. `push` returns before the handler finishes and keeps strict order inside each chat.
 */
export function createUpdateQueue(handle: (update: Update) => Promise<void>) {
  const chats = new Map<number | undefined, { tail: Promise<void>; pending: number }>();
  let pending = 0;
  let stopped = false;
  let waitingForRoom: (() => void)[] = [];

  async function run(update: Update): Promise<void> {
    // Telegram will not send a fetched update again, so messages still run. Only a button can start a trade,
    // and one started now could be cut off by the end of the shutdown.
    if (stopped && "callback_query" in update) return;
    try {
      await handle(update);
    } catch (error) {
      console.error("[telegram-bot] update handler failed", { updateId: update.update_id, error: error instanceof Error ? error.name : "unknown error" });
    }
  }

  return {
    /** Resolves at once, or when there is room again: until then Telegram keeps the updates that follow. */
    async push(update: Update): Promise<void> {
      const chatId = chatIdOf(update);
      const chat = chats.get(chatId) ?? { tail: Promise.resolve(), pending: 0 };
      if (chat.pending >= MAX_PENDING_PER_CHAT) {
        // Waiting for room here would let one flooding chat hold up all others.
        console.warn("[telegram-bot] update dropped, chat queue is full", { updateId: update.update_id });
        return;
      }
      chats.set(chatId, chat);
      chat.pending += 1;
      pending += 1;
      chat.tail = chat.tail.then(async () => {
        await run(update);
        chat.pending -= 1;
        pending -= 1;
        if (chat.pending === 0) chats.delete(chatId);
        if (pending < MAX_PENDING) {
          for (const resume of waitingForRoom) resume();
          waitingForRoom = [];
        }
      });
      if (pending >= MAX_PENDING) await new Promise<void>((resolve) => waitingForRoom.push(resolve));
    },
    /** Button taps that have not started are skipped from now on. The process exits once running work settles. */
    stop(): void {
      stopped = true;
    },
  };
}
