/**
 * Contract-shape tests for MatrixProvider implementing IChatProvider (Phase 2a).
 *
 * - Type-level: TypeScript checks that MatrixProvider satisfies IChatProvider at
 *   compile time via the assignability assertion below.
 * - Runtime smoke: accountIds / getSelf / ownsUserId against a configured-but-
 *   not-started provider; enrichment() returns undefined before start.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { MATRIX_TYPING_TIMEOUT_MS, MatrixProvider } from "../src/matrix/provider.js";
import type { IChatProvider, InboundChatEvent, OutboundTarget } from "../src/types.js";
import type { MatrixTypingRequest } from "../src/matrix/native-types.js";
import type { AppConfig } from "../src/config/index.js";

// ── Type-level check ─────────────────────────────────────────────────────────

// If MatrixProvider does NOT satisfy IChatProvider this assignment will be a
// compile-time error (caught by `tsc --noEmit`), not a runtime failure.
const _typeCheck: IChatProvider = null as unknown as MatrixProvider;
void _typeCheck;

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeProvider(opts: Partial<AppConfig["matrix"]> = {}): MatrixProvider {
  return new MatrixProvider(
    {
      enabled: false,
      trigger_hold_ms: 0,
      accounts: {},
      ...opts,
    } as AppConfig["matrix"],
  );
}

// ── Runtime smoke: before start() ────────────────────────────────────────────

test("MatrixProvider.id is 'matrix'", () => {
  const p = makeProvider();
  assert.equal(p.id, "matrix");
});

test("MatrixProvider.capabilities has all required Phase-2a fields", () => {
  const p = makeProvider();
  const c = p.capabilities;
  assert.equal(c.maxAttachmentsPerMessage, 1);
  assert.equal(c.maxMessageChars, 4000);
  assert.equal(c.formatting, "html");
  assert.equal(c.edits, true);
  assert.equal(c.deletes, true);
  assert.equal(c.pollCreate, true);
  assert.equal(c.pollVote, true);
  assert.equal(c.pins, true);
  assert.equal(c.voiceMessages, true);
  assert.equal(c.threads, true);
  assert.equal(c.history, true);
  assert.equal(c.encrypted, true);
  assert.equal(c.linkPreviews, "provider");
  assert.equal(c.singleAttachmentPerMessage, true);
  assert.equal(c.membershipRoster, true);
  assert.deepEqual(c.reactionKinds, ["unicode", "custom", "text"]);
});

test("accountIds() returns empty array before start()", () => {
  const p = makeProvider();
  assert.deepEqual(p.accountIds(), []);
});

test("getSelf() returns undefined for unknown account before start()", () => {
  const p = makeProvider();
  assert.equal(p.getSelf("any-account"), undefined);
});

test("ownsUserId() accepts '@' prefix", () => {
  const p = makeProvider();
  assert.equal(p.ownsUserId("@bot:example.org"), true);
});

test("ownsUserId() rejects non-'@' id", () => {
  const p = makeProvider();
  assert.equal(p.ownsUserId("123456789012345678"), false);
});

test("enrichment() returns undefined before start()", () => {
  const p = makeProvider();
  assert.equal(p.enrichment("main"), undefined);
});

test("history() returns undefined for an unstarted provider (unknown account)", () => {
  const p = makeProvider();
  // No accounts are running before start(); history() must return undefined for
  // a foreign/unknown target rather than throwing.
  const result = p.history({ provider: "matrix", timelineKey: "matrix:main:room:!r:h" });
  assert.equal(result, undefined);
});

test("history() returns undefined when the target has no resolvable roomId", () => {
  const p = makeProvider();
  // A target with no roomId and no resolvable timelineKey yields undefined.
  const result = p.history({ provider: "matrix" });
  assert.equal(result, undefined);
});

// ── start() with enabled:false sets host but populates no accounts ────────────

test("accountIds() remains empty when enabled:false after start()", async () => {
  const p = makeProvider({ enabled: false });
  await p.start({
    onEvent: () => {},
    onError: () => {},
    onReaction: () => {},
  });
  assert.deepEqual(p.accountIds(), []);
});

test("getSelf() returns undefined when enabled:false after start()", async () => {
  const p = makeProvider({ enabled: false });
  await p.start({
    onEvent: () => {},
    onError: () => {},
    onReaction: () => {},
  });
  assert.equal(p.getSelf("any"), undefined);
});

test("onEvent is called for delivered events when provider is started with host", async () => {
  const p = makeProvider({ enabled: false, trigger_hold_ms: 0 });
  const received: unknown[] = [];
  await p.start({
    onEvent: (e) => received.push(e),
    onError: () => {},
    onReaction: () => {},
  });
  // Drive emitWithTriggerHold directly (the private method used in poll).
  const emitFn = (p as unknown as {
    emitWithTriggerHold(e: object): void;
  }).emitWithTriggerHold.bind(p);
  const fakeEvent = {
    provider: "matrix",
    timelineKey: "matrix:bot:room:!r:h",
    event: {
      id: "e1", externalId: "e1", timelineKey: "matrix:bot:room:!r:h",
      provider: "matrix", role: "user",
      sender: { id: "@alice:h" }, body: "hi",
      timestamp: 0, receivedAt: 0,
    },
  };
  emitFn(fakeEvent);
  // The non-triggered message is emitted immediately (trigger stripped, trigger hold not buffered).
  assert.equal(received.length, 1);
});

test("a redaction on the native stream is surfaced as a reaction removal and as a deletion edit", async () => {
  const p = makeProvider({ enabled: false, trigger_hold_ms: 0 });
  const events: InboundChatEvent[] = [];
  const reactions: unknown[] = [];
  await p.start({ onEvent: (e) => events.push(e), onError: () => {}, onReaction: (e) => reactions.push(e) });
  const account = {
    accountId: "bot",
    selfUserId: "@bot:h",
    attachmentDir: "/tmp",
    client: {
      pollEvents: () => [
        {
          type: "reaction",
          event: { action: "remove", reactionEventId: "$msg", roomId: "!r:h", senderId: "@alice:h", reactedAtMs: 1_700_000_000_123 },
        },
      ],
    },
  };
  await (p as unknown as { poll(a: object): Promise<void> }).poll(account);
  assert.equal(reactions.length, 1, "the reaction store still sees it");
  assert.equal(events.length, 1);
  const deletion = events[0]!;
  assert.deepEqual(deletion.edit, {
    targetExternalId: "$msg",
    deleted: true,
    deletedBy: "@alice:h",
    lookupTimelineKeys: ["matrix:bot:room:!r:h", "matrix:bot:dm:!r:h"],
  });
  assert.equal(deletion.event.timestamp, 1_700_000_000_123, "the redaction's server time");
  assert.equal(deletion.event.sender.id, "@alice:h", "the redacting user");
  assert.equal(deletion.event.body, "");
  assert.equal(deletion.trigger, undefined);
});

test("a reaction add on the native stream is never a deletion", async () => {
  const p = makeProvider({ enabled: false, trigger_hold_ms: 0 });
  const events: unknown[] = [];
  await p.start({ onEvent: (e) => events.push(e), onError: () => {}, onReaction: () => {} });
  const account = {
    accountId: "bot",
    selfUserId: "@bot:h",
    attachmentDir: "/tmp",
    client: { pollEvents: () => [{ type: "reaction", event: { action: "add", reactionEventId: "$r", roomId: "!r:h", targetEventId: "$m", senderId: "@alice:h", reactedAtMs: 1 } }] },
  };
  await (p as unknown as { poll(a: object): Promise<void> }).poll(account);
  assert.equal(events.length, 0);
});

// ── setTyping: refresh-chain lifecycle (timeout, dedup, stop-race, revival) ──

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeTypingProvider(opts: {
  sendGate?: () => Promise<void> | undefined;
  onCall?: (req: MatrixTypingRequest) => void;
  failTrues?: number;
} = {}) {
  const provider = makeProvider({ enabled: false, trigger_hold_ms: 0 });
  const calls: MatrixTypingRequest[] = [];
  let failTrues = opts.failTrues ?? 0;
  const client = {
    setTyping: async (req: MatrixTypingRequest) => {
      calls.push(req);
      opts.onCall?.(req);
      if (req.typing) {
        await opts.sendGate?.();
        if (failTrues > 0) {
          failTrues -= 1;
          throw new Error("transient network error");
        }
      }
    },
    stop: () => {},
  };
  (provider as unknown as { accounts: Map<string, unknown> }).accounts.set("main", {
    accountId: "main",
    client,
    selfUserId: "@bot:example.org",
    attachmentDir: "/tmp",
  });
  const chains = (
    provider as unknown as { typingChains: Map<string, { timer?: NodeJS.Timeout; inFlight?: Promise<void> }> }
  ).typingChains;
  return { provider, chains, calls };
}

const typingTarget: OutboundTarget = {
  provider: "matrix",
  timelineKey: "matrix:main:room:!room:example.org",
  accountId: "main",
  roomId: "!room:example.org",
};

test("MatrixProvider.setTyping sends 30s timeout, dedups keepalive repeats, and clears on false", async () => {
  const { provider, chains, calls } = makeTypingProvider();

  await provider.setTyping(typingTarget, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    roomId: "!room:example.org",
    typing: true,
    timeoutMs: MATRIX_TYPING_TIMEOUT_MS,
  });
  assert.equal(chains.size, 1);
  assert.ok(chains.get("main:!room:example.org")?.timer, "refresh timer must be scheduled");

  await provider.setTyping(typingTarget, true);
  await provider.setTyping(typingTarget, true);
  assert.equal(calls.length, 1, "keepalive repeats while chain is live must be no-ops");

  await provider.setTyping(typingTarget, false);
  assert.equal(chains.size, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { roomId: "!room:example.org", typing: false });
});

test("MatrixProvider.setTyping(false) during an in-flight send waits for it before sending false and cancels refresh", async () => {
  const gate = deferred();
  const started = deferred();
  const order: string[] = [];
  const { provider, chains, calls } = makeTypingProvider({
    sendGate: () => gate.promise,
    onCall: (req) => {
      order.push(req.typing ? "true:start" : "false:start");
      if (req.typing) started.resolve();
    },
  });

  const startPromise = provider.setTyping(typingTarget, true);
  await started.promise;
  assert.equal(chains.size, 1);

  const stopPromise = provider.setTyping(typingTarget, false);
  // Stop removes the chain synchronously but must not send `typing: false`
  // until the in-flight `typing: true` settles.
  assert.equal(chains.size, 0);
  assert.deepEqual(order, ["true:start"]);

  gate.resolve();
  await Promise.all([startPromise, stopPromise]);

  assert.deepEqual(order, ["true:start", "false:start"]);
  assert.equal(chains.size, 0, "resolved in-flight send must not schedule another refresh");
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.typing, false);
});

test("MatrixProvider.setTyping(false) does not clobber a newer setTyping(true) started while awaiting in-flight", async () => {
  const firstGate = deferred();
  const firstStarted = deferred();
  let trueCalls = 0;
  const { provider, chains, calls } = makeTypingProvider({
    sendGate: () => (trueCalls === 1 ? firstGate.promise : undefined),
    onCall: (req) => {
      if (req.typing) {
        trueCalls += 1;
        if (trueCalls === 1) firstStarted.resolve();
      }
    },
  });

  const firstStart = provider.setTyping(typingTarget, true);
  await firstStarted.promise;

  // First session stops while its PUT is in flight; second session starts immediately.
  const firstStop = provider.setTyping(typingTarget, false);
  await provider.setTyping(typingTarget, true);
  assert.equal(chains.size, 1);

  firstGate.resolve();
  await Promise.all([firstStart, firstStop]);

  assert.equal(chains.size, 1, "second session's chain must stay alive");
  assert.equal(
    calls.filter((c) => !c.typing).length,
    0,
    "stale stop must not emit typing:false after a newer chain started",
  );

  await provider.setTyping(typingTarget, false);
  assert.equal(chains.size, 0);
});

test("MatrixProvider.setTyping deregisters on transient failure and revives on next keepalive tick", async () => {
  const { provider, chains, calls } = makeTypingProvider({ failTrues: 1 });

  await provider.setTyping(typingTarget, true);
  assert.equal(calls.length, 1);
  assert.equal(chains.size, 0, "failed send must deregister chain");

  await provider.setTyping(typingTarget, true);
  assert.equal(calls.length, 2);
  assert.equal(chains.size, 1, "next keepalive tick must revive chain");

  await provider.setTyping(typingTarget, false);
  assert.equal(chains.size, 0);
});

test("MatrixProvider.stop() cancels active typing chains", async () => {
  const { provider, chains } = makeTypingProvider();
  await provider.setTyping(typingTarget, true);
  assert.equal(chains.size, 1);
  await provider.stop();
  assert.equal(chains.size, 0);
});
