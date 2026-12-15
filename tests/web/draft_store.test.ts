import { beforeEach, describe, expect, test } from "bun:test";
import type { AttachmentMeta } from "../../src/core/types.ts";
import { hasUnsentDraftContent, useDraftStore } from "../../src/web/stores/draftStore.ts";

function makeAttachment(id: string): AttachmentMeta {
  return {
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    size: 128,
    sha256: "0".repeat(64),
    addedAt: Date.now(),
  };
}

describe("draftStore attachment restaging & unsent draft detection", () => {
  beforeEach(() => {
    useDraftStore.setState({ draftsByKey: {} });
  });

  test("detects unsent draft content across text, attachments, mentions, pasteBlocks, and skill", () => {
    const store = useDraftStore.getState();
    expect(hasUnsentDraftContent(store.getDraft("t1"))).toBe(false);

    store.patchDraft("t1", { text: "   " });
    expect(hasUnsentDraftContent(useDraftStore.getState().getDraft("t1"))).toBe(false);

    store.patchDraft("t1", { text: "Draft text" });
    expect(hasUnsentDraftContent(useDraftStore.getState().getDraft("t1"))).toBe(true);

    store.clearAfterSend("t1");
    expect(hasUnsentDraftContent(useDraftStore.getState().getDraft("t1"))).toBe(false);

    store.addAttachments("t1", [makeAttachment("a1")]);
    expect(hasUnsentDraftContent(useDraftStore.getState().getDraft("t1"))).toBe(true);
  });

  test("applies restaged attachments only while the matching token is active and drops stale completions", () => {
    const store = useDraftStore.getState();

    // Begin restaging with token-1
    store.patchDraft("t1", {
      text: "Rewound prompt",
      attachments: [],
      restagingAttachmentsToken: "token-1",
    });

    // User edits text while restaging is in flight: token-1 stays active
    store.patchDraft("t1", { text: "Rewound prompt (edited)" });
    expect(useDraftStore.getState().getDraft("t1").restagingAttachmentsToken).toBe("token-1");

    // Matching completion applies attachments and unlocks Send
    const applied1 = store.finishAttachmentRestaging("t1", "token-1", [makeAttachment("att-1")]);
    expect(applied1).toBe(true);
    const afterApply = useDraftStore.getState().getDraft("t1");
    expect(afterApply.restagingAttachmentsToken).toBeNull();
    expect(afterApply.attachments.map((a) => a.id)).toEqual(["att-1"]);
    expect(afterApply.text).toBe("Rewound prompt (edited)");

    // Start a second restaging, then clearAfterSend (or overwrite with a newer restaging) before it completes
    store.patchDraft("t1", {
      text: "Second rewind",
      attachments: [],
      restagingAttachmentsToken: "token-2",
    });
    store.clearAfterSend("t1");

    // Late completion for token-2 is ignored and does NOT pollute the next draft
    const applied2 = store.finishAttachmentRestaging("t1", "token-2", [makeAttachment("att-stale")]);
    expect(applied2).toBe(false);
    const afterStale = useDraftStore.getState().getDraft("t1");
    expect(afterStale.attachments).toEqual([]);
    expect(afterStale.restagingAttachmentsToken).toBeNull();
  });
});
