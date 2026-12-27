import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Cache } from "./cache.js";

describe("Cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stores and retrieves values", () => {
    const cache = new Cache(300);
    cache.set("key1", { data: "hello" });
    expect(cache.get("key1")).toEqual({ data: "hello" });
  });

  it("returns undefined for missing keys", () => {
    const cache = new Cache(300);
    expect(cache.get("nonexistent")).toBeUndefined();
  });

  it("expires entries after TTL", () => {
    const cache = new Cache(10); // 10 second TTL
    cache.set("key1", "value");
    expect(cache.get("key1")).toBe("value");

    vi.advanceTimersByTime(10_000);
    expect(cache.get("key1")).toBeUndefined();
  });

  it("respects custom TTL per entry", () => {
    const cache = new Cache(300);
    cache.set("short", "value", 5); // 5 seconds
    cache.set("long", "value", 600); // 600 seconds

    vi.advanceTimersByTime(6_000);
    expect(cache.get("short")).toBeUndefined();
    expect(cache.get("long")).toBe("value");
  });

  it("evicts oldest entry when at capacity", () => {
    const cache = new Cache(300, 3);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    cache.set("d", 4); // should evict "a"

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(2);
    expect(cache.get("d")).toBe(4);
  });

  it("LRU: get moves entry to end, avoiding eviction", () => {
    const cache = new Cache(300, 3);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);

    cache.get("a"); // touch "a", making "b" the oldest
    cache.set("d", 4); // should evict "b" (oldest untouched)

    expect(cache.get("a")).toBe(1);
    expect(cache.get("b")).toBeUndefined();
  });

  it("invalidates all entries", () => {
    const cache = new Cache(300);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.invalidate();

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeUndefined();
  });

  it("invalidates by pattern", () => {
    const cache = new Cache(300);
    cache.set("connection:0:/clients:list", 1);
    cache.set("connection:0:/journals:list", 2);
    cache.set("connection:1:/clients:list", 3);

    cache.invalidate("connection:0:");

    expect(cache.get("connection:0:/clients:list")).toBeUndefined();
    expect(cache.get("connection:0:/journals:list")).toBeUndefined();
    expect(cache.get("connection:1:/clients:list")).toBe(3);
  });

  it("does not evict another key when overwriting an existing key at capacity", () => {
    const cache = new Cache(300, 2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 3);
    expect(cache.get("a")).toBe(3);
    expect(cache.get("b")).toBe(2);
  });

  it("refreshes eviction order when overwriting a key", () => {
    const cache = new Cache(300, 2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 3);
    cache.set("c", 4);
    expect(cache.get("a")).toBe(3);
    expect(cache.get("b")).toBeUndefined();
  });

  it("enforces capacity even with an empty key or no storage", () => {
    const cache = new Cache(300, 1);
    cache.set("", 1);
    cache.set("a", 2);
    expect(cache.get("")).toBeUndefined();
    const disabled = new Cache(300, 0);
    disabled.set("a", 1);
    expect(disabled.get("a")).toBeUndefined();
  });

  it("treats ttlSeconds=0 as immediate expiry", () => {
    const cache = new Cache(10); // 10 second default
    cache.set("zero-ttl", "old");
    cache.set("zero-ttl", "value", 0);
    // 0 means expire immediately
    expect(cache.get("zero-ttl")).toBeUndefined();
  });

  it("uses default TTL when ttlSeconds is omitted", () => {
    const cache = new Cache(10);
    cache.set("default-ttl", "value");
    expect(cache.get("default-ttl")).toBe("value");
    vi.advanceTimersByTime(11_000);
    expect(cache.get("default-ttl")).toBeUndefined();
  });

  describe("generation guard", () => {
    it("setIfSameGeneration writes when generation matches", () => {
      const cache = new Cache(300);
      const gen = cache.generation;
      cache.setIfSameGeneration("key", "value", gen);
      expect(cache.get("key")).toBe("value");
    });

    it("setIfSameGeneration skips write when generation changed after invalidate", () => {
      const cache = new Cache(300);
      const gen = cache.generation;
      cache.invalidate(); // increments generation
      cache.setIfSameGeneration("key", "stale-value", gen);
      expect(cache.get("key")).toBeUndefined();
    });

    it("invalidate increments generation", () => {
      const cache = new Cache(300);
      const before = cache.generation;
      cache.invalidate();
      expect(cache.generation).toBe(before + 1);
    });

    it("pattern invalidate also increments generation", () => {
      const cache = new Cache(300);
      cache.set("prefix:a", 1);
      const before = cache.generation;
      cache.invalidate("prefix:");
      expect(cache.generation).toBe(before + 1);
    });

    it("setIfSameGeneration respects custom TTL", () => {
      const cache = new Cache(300);
      const gen = cache.generation;
      cache.setIfSameGeneration("short", "value", gen, 5);
      expect(cache.get("short")).toBe("value");
      vi.advanceTimersByTime(6_000);
      expect(cache.get("short")).toBeUndefined();
    });

    it("generation starts at 0", () => {
      const cache = new Cache(300);
      expect(cache.generation).toBe(0);
    });

    it("multiple invalidates increment generation each time", () => {
      const cache = new Cache(300);
      cache.invalidate();
      cache.invalidate();
      cache.invalidate();
      expect(cache.generation).toBe(3);
    });
  });

  describe("M02 exact invalidation", () => {
    const keys = [
      "connection:0:/items:list:",
      "connection:0:/items:list:page=1",
      "connection:0:/items:list:page=10",
      "connection:0:/items:listAll",
    ] as const;

    it.each([...keys, "connection:0:/items:list:page=404"])(
      "removes only the exact key %s, advances generation once, and blocks stale writes",
      key => {
        const cache = new Cache(300);
        for (const candidate of keys) cache.set(candidate, candidate);
        const generation = cache.generation;

        cache.invalidateExact(key);
        cache.setIfSameGeneration(key, "stale", generation);

        expect(cache.generation).toBe(generation + 1);
        expect(cache.get(key)).toBeUndefined();
        for (const sibling of keys) {
          if (sibling !== key) expect(cache.get(sibling)).toBe(sibling);
        }
      },
    );
  });
});
