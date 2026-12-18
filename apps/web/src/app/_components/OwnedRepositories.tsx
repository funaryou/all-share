"use client";

import { useEffect, useRef, useState } from "react";
import RetryButton from "./RetryButton";

type Repository = { id: number; name: string };

function isRepository(value: unknown): value is Repository {
  return typeof value === "object" && value !== null &&
    "id" in value && typeof value.id === "number" &&
    Number.isSafeInteger(value.id) && value.id > 0 &&
    "name" in value && typeof value.name === "string" && value.name !== "";
}

export default function OwnedRepositories() {
  const [items, setItems] = useState<Repository[] | null>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ name: string; key: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch("/api/repositories", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const { repositories } = await response.json();
        if (!Array.isArray(repositories) || !repositories.every(isRepository)) {
          throw new Error();
        }
        if (!controller.signal.aborted) setItems(repositories);
      } catch {
        if (!controller.signal.aborted) setItems(null);
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !items) return;
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "").trim();
    if (!name || [...name].length > 100) {
      setError("リポジトリ名は1〜100文字で入力してください。");
      return;
    }
    setSaving(true);
    setError("");
    try {
      // A retry after a lost response must reuse the same key.
      if (request.current?.name !== name) {
        request.current = { name, key: crypto.randomUUID() };
      }
      const response = await fetch("/api/repositories", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": request.current.key,
        },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error();
      const created: unknown = await response.json();
      if (!isRepository(created)) throw new Error();
      setItems([created, ...items]);
      form.reset();
      request.current = null;
    } catch {
      setError("作成できませんでした。もう一度お試しください。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="home-card" aria-labelledby="owned-heading">
      <h2 id="owned-heading" className="text-lg font-bold text-[var(--navy)]">
        所有するリポジトリ
      </h2>
      {items === undefined ? (
        <p role="status" className="mt-4">読み込み中…</p>
      ) : items === null ? (
        <>
          <p role="alert" className="alert-error mt-4">リポジトリを取得できませんでした。</p>
          <RetryButton />
        </>
      ) : (
        <>
          <div aria-live="polite" className="mt-4">
            {items.length ? (
              <ul className="divide-y divide-[var(--line)]">
                {items.map(item => <li key={item.id} className="py-2 wrap-anywhere">{item.name}</li>)}
              </ul>
            ) : (
              <p>まだリポジトリがありません。</p>
            )}
          </div>
          <form method="post" onSubmit={create} className="mt-6">
            <label className="field-label" htmlFor="repository-name">新しいリポジトリ名</label>
            <input id="repository-name" className="field-input" name="name" required disabled={saving} />
            {error && <p className="field-error" role="alert">{error}</p>}
            <button className="btn-primary mt-4" type="submit" disabled={saving}>
              {saving ? "作成中…" : "非公開で作成"}
            </button>
          </form>
        </>
      )}
    </section>
  );
}
