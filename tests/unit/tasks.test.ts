import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatDueDate,
  isOverdue,
  parseTaskFilter,
  sortTasks,
  taskListWhere,
} from "../../src/lib/tasks";

// Run with: npm run test:unit

const now = new Date("2026-12-11T12:00:00.000Z");
const day = 24 * 60 * 60 * 1000;
const at = (offsetDays: number) => new Date(now.getTime() + offsetDays * day);

describe("isOverdue (#78)", () => {
  it("open task with a due date in the past is overdue", () => {
    assert.equal(isOverdue({ dueDate: at(-3), done: false }, now), true);
    assert.equal(isOverdue({ dueDate: at(-3).toISOString(), done: false }, now), true);
  });

  it("future, missing due date or done is not overdue", () => {
    assert.equal(isOverdue({ dueDate: at(10), done: false }, now), false);
    assert.equal(isOverdue({ dueDate: null, done: false }, now), false);
    assert.equal(isOverdue({ dueDate: at(-3), done: true }, now), false);
    assert.equal(isOverdue({ dueDate: now, done: false }, now), false);
  });
});

describe("taskListWhere (#78)", () => {
  const userId = "user-1";

  it("all: open tasks, optionally including done ones", () => {
    assert.deepEqual(taskListWhere("all", { userId, now }), { done: false });
    assert.deepEqual(taskListWhere("all", { userId, includeDone: true, now }), {});
  });

  it("mine: assigned to the logged-in user", () => {
    assert.deepEqual(taskListWhere("mine", { userId, now }), { done: false, assignedToId: userId });
    assert.deepEqual(taskListWhere("mine", { userId, includeDone: true, now }), { assignedToId: userId });
  });

  it("overdue: open with a due date before now, includeDone has no effect", () => {
    const expected = { done: false, dueDate: { lt: now } };
    assert.deepEqual(taskListWhere("overdue", { userId, now }), expected);
    assert.deepEqual(taskListWhere("overdue", { userId, includeDone: true, now }), expected);
  });
});

describe("parseTaskFilter", () => {
  it("accepts the three filters, falls back to all", () => {
    assert.equal(parseTaskFilter("mine"), "mine");
    assert.equal(parseTaskFilter("overdue"), "overdue");
    assert.equal(parseTaskFilter("all"), "all");
    assert.equal(parseTaskFilter(null), "all");
    assert.equal(parseTaskFilter("ALL"), "all");
    assert.equal(parseTaskFilter("<script>"), "all");
  });
});

describe("sortTasks (#78)", () => {
  it("overdue/earliest first, without due date last, done after open", () => {
    const tasks = [
      { id: "none", dueDate: null, done: false, createdAt: at(-1) },
      { id: "future", dueDate: at(10), done: false, createdAt: at(-1) },
      { id: "done-past", dueDate: at(-5), done: true, createdAt: at(-1) },
      { id: "past", dueDate: at(-3), done: false, createdAt: at(-1) },
      { id: "very-past", dueDate: at(-30).toISOString(), done: false, createdAt: at(-1) },
      { id: "soon", dueDate: at(1), done: false, createdAt: at(-1) },
    ];
    assert.deepEqual(
      sortTasks(tasks).map((t) => t.id),
      ["very-past", "past", "soon", "future", "none", "done-past"]
    );
  });

  it("ties by creation time, does not mutate the input", () => {
    const tasks = [
      { id: "b", dueDate: null, done: false, createdAt: at(-1) },
      { id: "a", dueDate: null, done: false, createdAt: at(-2) },
    ];
    assert.deepEqual(sortTasks(tasks).map((t) => t.id), ["a", "b"]);
    assert.deepEqual(tasks.map((t) => t.id), ["b", "a"]);
  });
});

describe("formatDueDate", () => {
  it("formats dd.mm.yyyy in Berlin time", () => {
    assert.equal(formatDueDate(new Date("2026-03-05T10:00:00.000Z")), "05.03.2026");
    // 23:30 UTC is already the next day in Berlin.
    assert.equal(formatDueDate("2026-12-31T23:30:00.000Z"), "01.01.2027");
  });
});
