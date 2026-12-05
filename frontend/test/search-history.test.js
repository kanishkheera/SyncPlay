import test from "node:test";
import assert from "node:assert/strict";
import { addSearchHistory, searchHistoryStorageKey } from "../src/lib/searchHistory.js";

test("search history keeps distinct prior queries and moves repeats to the front", () => {
  assert.deepEqual(addSearchHistory(["Jazz", "Indie"], " jazz "), ["jazz", "Indie"]);
  assert.deepEqual(addSearchHistory(["Jazz"], "   "), ["Jazz"]);
});

test("search history storage is stable across rooms and isolated by browser profile", () => {
  assert.equal(searchHistoryStorageKey("profile-one"), searchHistoryStorageKey("profile-one"));
  assert.notEqual(searchHistoryStorageKey("profile-one"), searchHistoryStorageKey("profile-two"));
});

test("search history is capped without discarding recent searches", () => {
  const history = Array.from({ length: 25 }, (_, index) => `query ${index}`);
  const updated = addSearchHistory(history, "new query");
  assert.equal(updated.length, 20);
  assert.equal(updated[0], "new query");
  assert.equal(updated.at(-1), "query 18");
});
