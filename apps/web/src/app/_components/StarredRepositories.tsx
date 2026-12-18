"use client";

import { useEffect, useState } from "react";
import RetryButton from "./RetryButton";
import { fetchStarredIds, updateStar } from "./stars";

type Entry = { id: number; name: string };

export default function StarredRepositories() {
  const [entries, setEntries] = useState<Entry[] | null>();
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    // The list returns ids only; each viewable repository supplies its name.
    // Entries that are no longer readable are dropped.
    async function load() {
      try {
        const ids = await fetchStarredIds(controller.signal);
        const details = await Promise.all(ids.map(async (id) => {
          const response = await fetch(`/api/repositories/${id}`, {
            cache: "no-store",
            signal: controller.signal,
          });
          if (!response.ok) return null;
          const { repository } = await response.json();
          return repository?.id === id && typeof repository.name === "string"
            ? { id, name: repository.name }
            : null;
        }));
        if (!controller.signal.aborted) {
          setEntries(details.filter((entry): entry is Entry => entry !== null));
        }
      } catch {
        if (!controller.signal.aborted) setEntries(null);
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  async function unstar(id: number) {
    if (removingId !== null) return;
    setRemovingId(id);
    setError("");
    try {
      await updateStar(id, false);
      setEntries((previous) => previous?.filter((entry) => entry.id !== id));
    } catch {
      setError("スターを外せませんでした。もう一度お試しください。");
    } finally {
      setRemovingId(null);
    }
  }

  return (
    <section className="home-card mt-6" aria-labelledby="starred-heading">
      <h2 id="starred-heading" className="text-lg font-bold text-[var(--navy)]">
        スター付きリポジトリ
      </h2>
      {entries === undefined ? (
        <p role="status" className="mt-4">読み込み中…</p>
      ) : entries === null ? (
        <>
          <p role="alert" className="alert-error mt-4">スター一覧を取得できませんでした。</p>
          <RetryButton />
        </>
      ) : entries.length === 0 ? (
        <p className="mt-4">スターを付けたリポジトリはありません。</p>
      ) : (
        <ul className="mt-4 divide-y divide-[var(--line)]">
          {entries.map((entry) => (
            <li key={entry.id} className="flex items-center justify-between gap-3 py-2 wrap-anywhere">
              <span>{entry.name}</span>
              <button
                type="button"
                className="btn-secondary"
                disabled={removingId !== null}
                onClick={() => unstar(entry.id)}
              >
                {removingId === entry.id ? "解除中…" : "スターを外す"}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="field-error mt-2">{error}</p>}
    </section>
  );
}
