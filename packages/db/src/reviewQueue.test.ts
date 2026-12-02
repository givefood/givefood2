import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS_SQL } from "./schema.testkit";
import { insertFoodbank, sqliteD1 } from "./sqliteD1.testkit";
import {
  countPendingReviewItems,
  getReviewItem,
  getReviewItemsForFoodbank,
  getReviewQueue,
  getReviewQueueTotals,
  insertReviewItems,
  setFoodbankFieldIfUnchanged,
  setReviewItemStatus,
} from "./reviewQueue";
import { deleteFoodbankCascade } from "./foodbankAdmin";
import type { Session } from "./types";

// The review queue's storage, against the real migrated schema: the CHECK
// constraints in 0026 are part of the contract (an unknown kind or status
// must be refused by the database, not just by the route), so they are
// exercised here rather than assumed.

let db: DatabaseSync;
let session: Session;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  session = sqliteD1(db).binding.withSession("first-unconstrained") as unknown as Session;
  insertFoodbank(db, { id: 1, name: "Abingdon", slug: "abingdon" });
  insertFoodbank(db, { id: 2, name: "Bingley", slug: "bingley" });
});

const change = { kind: "change" as const, field: "phone_number", old_value: "01234 567890", new_value: "01234 000000", title: "Phone", source_url: "https://example.org/contact", evidence: "Call us on 01234 000000" };

describe("insertReviewItems", () => {
  it("stores every field of each proposal as pending, and returns the ids in order", async () => {
    const ids = await insertReviewItems(session, 1, "b1", [change, { kind: "flag", title: "Site says it has closed", detail: "Banner on the homepage" }]);
    expect(ids).toHaveLength(2);
    const first = await getReviewItem(session, ids[0]!);
    expect(first).toMatchObject({ foodbank_id: 1, batch: "b1", kind: "change", field: "phone_number", old_value: "01234 567890", new_value: "01234 000000", status: "pending", decided: null });
    const second = await getReviewItem(session, ids[1]!);
    expect(second).toMatchObject({ kind: "flag", field: null, title: "Site says it has closed", detail: "Banner on the homepage" });
  });

  it("does nothing for an empty batch", async () => {
    expect(await insertReviewItems(session, 1, "b1", [])).toEqual([]);
    expect((await getReviewQueueTotals(session)).items).toBe(0);
  });

  it("is refused by the database for an unknown kind, and stores nothing from that batch", async () => {
    await expect(insertReviewItems(session, 1, "b1", [change, { kind: "delete" as never, title: "x" }])).rejects.toThrow();
    expect((await getReviewQueueTotals(session)).items).toBe(0);
  });
});

describe("the queue", () => {
  it("lists food banks with pending items, oldest filed first, with counts", async () => {
    await insertReviewItems(session, 2, "b1", [change]);
    await insertReviewItems(session, 1, "b2", [change, change]);
    const queue = await getReviewQueue(session);
    expect(queue.map((q) => [q.slug, q.pending])).toEqual([
      ["bingley", 1],
      ["abingdon", 2],
    ]);
    expect(await getReviewQueueTotals(session)).toEqual({ foodbanks: 2, items: 3 });
  });

  it("drops a food bank from the queue once nothing is pending", async () => {
    const [id] = await insertReviewItems(session, 2, "b1", [change]);
    await setReviewItemStatus(session, id!, "pending", "rejected", "jason@givefood.org.uk");
    expect(await getReviewQueue(session)).toEqual([]);
    expect(await countPendingReviewItems(session, 2)).toBe(0);
  });
});

describe("getReviewItemsForFoodbank", () => {
  it("shows changes, then flags, then 'nothing to change', including ones already decided in the same batch", async () => {
    const ids = await insertReviewItems(session, 1, "b1", [{ kind: "none", title: "Nothing to change" }, { kind: "flag", title: "Flag" }, change]);
    await setReviewItemStatus(session, ids[2]!, "pending", "accepted", "jason@givefood.org.uk");
    const items = await getReviewItemsForFoodbank(session, 1);
    expect(items.map((i) => [i.kind, i.status])).toEqual([
      ["change", "accepted"],
      ["flag", "pending"],
      ["none", "pending"],
    ]);
  });

  it("leaves out older, finished batches while one is pending", async () => {
    const [old] = await insertReviewItems(session, 1, "old", [change]);
    await setReviewItemStatus(session, old!, "pending", "accepted", "jason@givefood.org.uk");
    await insertReviewItems(session, 1, "new", [{ kind: "flag", title: "New flag" }]);
    expect((await getReviewItemsForFoodbank(session, 1)).map((i) => i.batch)).toEqual(["new"]);
  });

  it("shows the latest batch once everything is decided, so a change can be undone", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [change]);
    await setReviewItemStatus(session, id!, "pending", "accepted", "jason@givefood.org.uk");
    expect((await getReviewItemsForFoodbank(session, 1)).map((i) => i.id)).toEqual([id]);
  });

  it("never shows another food bank's items", async () => {
    await insertReviewItems(session, 2, "b1", [change]);
    expect(await getReviewItemsForFoodbank(session, 1)).toEqual([]);
  });
});

describe("setReviewItemStatus", () => {
  it("moves an item only from the status it was asked to move it from", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [change]);
    expect(await setReviewItemStatus(session, id!, "pending", "accepted", "jason@givefood.org.uk")).toBe(true);
    // A second Accept (another tab, a double keypress) is a no-op.
    expect(await setReviewItemStatus(session, id!, "pending", "accepted", "jason@givefood.org.uk")).toBe(false);
    expect(await setReviewItemStatus(session, id!, "pending", "rejected", "jason@givefood.org.uk")).toBe(false);
    const item = await getReviewItem(session, id!);
    expect(item).toMatchObject({ status: "accepted", decided_by: "jason@givefood.org.uk" });
    expect(item!.decided).toMatch(/^\d{4}-\d{2}-\d{2} /);
  });

  it("is refused by the database for an unknown status", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [change]);
    await expect(setReviewItemStatus(session, id!, "pending", "approved" as never, "x")).rejects.toThrow();
  });
});

describe("setFoodbankFieldIfUnchanged", () => {
  const phone = () => (db.prepare("SELECT phone_number, edited FROM foodbank WHERE id = 1").get() as { phone_number: string | null; edited: string });

  it("writes and stamps edited when the field still holds the expected value", async () => {
    db.prepare("UPDATE foodbank SET phone_number = '01234567890' WHERE id = 1").run();
    expect(await setFoodbankFieldIfUnchanged(session, 1, "phone_number", "01234567890", "01234000000")).toBe(true);
    expect(phone().phone_number).toBe("01234000000");
    expect(phone().edited).not.toBe("2020-01-01 00:00:00.000000");
  });

  it("writes nothing when someone saved the field in between", async () => {
    db.prepare("UPDATE foodbank SET phone_number = '07000000000' WHERE id = 1").run();
    expect(await setFoodbankFieldIfUnchanged(session, 1, "phone_number", "01234567890", "01234000000")).toBe(false);
    expect(phone().phone_number).toBe("07000000000");
  });

  it("treats NULL and empty alike", async () => {
    db.prepare("UPDATE foodbank SET rss_url = NULL WHERE id = 1").run();
    expect(await setFoodbankFieldIfUnchanged(session, 1, "rss_url", "", "https://example.org/feed")).toBe(true);
  });

  it("refuses a column name that could carry SQL", async () => {
    await expect(setFoodbankFieldIfUnchanged(session, 1, "phone_number = 1; --", "", "x")).rejects.toThrow(/unexpected column/);
  });
});

describe("deleting a food bank", () => {
  it("takes its proposals with it, so a reused id inherits nothing", async () => {
    await insertReviewItems(session, 1, "b1", [change]);
    await deleteFoodbankCascade(session, 1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_item").get()).toEqual({ n: 0 });
    expect(await getReviewQueueTotals(session)).toEqual({ foodbanks: 0, items: 0 });
  });
});
