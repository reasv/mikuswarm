/**
 * The trigger group is persisted (`timeline_events.trigger_group_id`) on EVERY
 * provider, not only on providers with one attachment per message. The column is
 * what makes a trigger's media caption-eligible and feeds the image-block cascade;
 * providers like Discord (many attachments per message) and IRC (none) used to
 * skip the whole step, so their triggers never had their media captioned. Only the
 * backward attachment lookback stays gated on `singleAttachmentPerMessage`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { startHarness, type AppHarness } from "./helpers/app-harness.js";
import { isRecordTurnRequest, type FakeLlmReply } from "./helpers/fake-llm.js";

const send = (message: string): FakeLlmReply => ({ toolCalls: [{ name: "send_message", args: { message, is_reply: false, final: true } }] });

const groupOf = (h: AppHarness, externalId: string): string | null =>
  h.query<{ trigger_group_id: string | null }>("select trigger_group_id from timeline_events where external_id = ?", externalId)[0]
    ?.trigger_group_id ?? null;

const completed = (h: AppHarness) => () =>
  h.query<{ status: string }>("select status from agent_sessions").some((r) => r.status === "completed");

const IMAGE = { id: "att-1", mediaType: "image", mimeType: "image/png", filename: "cat.png", sizeBytes: 10, remoteUrl: "mxc://fake/cat" } as never;

for (const single of [false, true]) {
  test(`trigger group persisted with singleAttachmentPerMessage=${single}; lookback only when true`, async () => {
    const h = await startHarness({
      capabilities: { singleAttachmentPerMessage: single },
      script: (req) => (isRecordTurnRequest(req) ? { text: "NO_REPLY" } : send("ok")),
    });
    try {
      const now = Date.now();
      const picture = h.say("", { attachments: [IMAGE], timestamp: now - 2000 });
      await h.until(() => h.query("select 1 from timeline_events where external_id = ?", picture).length === 1, "picture stored");
      const trigger = h.say("what is this?", { mention: true, timestamp: now });
      await h.until(completed(h), "session completed");

      assert.equal(groupOf(h, trigger), `evt-${trigger}`, "the trigger's own trigger_group_id is always written");
      assert.equal(
        groupOf(h, picture),
        single ? `evt-${trigger}` : null,
        single
          ? "single-attachment providers pull the preceding attachment message into the group"
          : "multi/no-attachment providers do not run the attachment lookback",
      );
    } finally {
      await h.stop();
    }
  });
}
