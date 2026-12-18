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

type Detail = Repository & { description: string; isAllowed: boolean; updatedAt: string };

type EditProps = {
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onSaved: () => void;
};

function RepositorySettings({ detail, saving, setSaving, onSaved }: EditProps & { detail: Detail }) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const description = String(fields.get("description") ?? "").trim();
    const isAllowed = fields.has("isAllowed");
    if (!name || [...name].length > 100 || [...description].length > 500) {
      setError("名前は1〜100文字、説明は500文字以内で入力してください。");
      return;
    }
    const changes: Partial<Pick<Detail, "name" | "description" | "isAllowed">> = {};
    if (name !== detail.name) changes.name = name;
    if (description !== detail.description) changes.description = description;
    if (isAllowed !== detail.isAllowed) changes.isAllowed = isAllowed;
    if (!Object.keys(changes).length) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/repositories/${detail.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      if (response.status !== 204) throw new Error();
      onSaved();
    } catch {
      setError("設定を保存できませんでした。入力内容を確認してもう一度お試しください。");
    } finally {
      setSaving(false);
    }
  }

  if (!editing) {
    return (
      <button type="button" className="btn-secondary mt-4" disabled={saving}
        onClick={() => { setError(""); setEditing(true); }}>
        設定を編集
      </button>
    );
  }
  return (
    <form method="post" onSubmit={save} className="mt-4">
      <fieldset disabled={saving}>
        <label className="field-label" htmlFor="edit-name">リポジトリ名</label>
        <input className="field-input" id="edit-name" name="name" defaultValue={detail.name} required />
        <label className="field-label mt-4" htmlFor="edit-description">説明</label>
        <textarea className="field-input" id="edit-description" name="description" defaultValue={detail.description} />
        <label className="mt-4 flex items-center gap-2">
          <input type="checkbox" name="isAllowed" defaultChecked={detail.isAllowed} />
          このリポジトリを公開する
        </label>
        {error && <p role="alert" className="field-error">{error}</p>}
        <button type="submit" className="btn-primary mt-4">{saving ? "保存中…" : "設定を保存"}</button>
        <button type="button" className="btn-secondary mt-2" onClick={() => setEditing(false)}>キャンセル</button>
      </fieldset>
    </form>
  );
}

function RepositoryDetail({ id, ...editProps }: EditProps & { id: number }) {
  const [detail, setDetail] = useState<Detail | string>();

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(`/api/repositories/${id}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 404) {
          setDetail("このリポジトリは見つからないか、閲覧できません。");
          return;
        }
        if (!response.ok) throw new Error();
        const { repository } = await response.json();
        if (repository?.id !== id || typeof repository.name !== "string" || !repository.name ||
            typeof repository.description !== "string" ||
            typeof repository.isAllowed !== "boolean" ||
            typeof repository.updatedAt !== "string" ||
            Number.isNaN(Date.parse(repository.updatedAt))) throw new Error();
        setDetail(repository);
      } catch {
        if (!controller.signal.aborted) setDetail("詳細を取得できませんでした。");
      }
    }
    void load();
    return () => controller.abort();
  }, [id]);

  if (detail === undefined) return <p role="status">詳細を読み込み中…</p>;
  if (typeof detail === "string") return <p role="alert" className="field-error">{detail}</p>;
  return (
    <div className="mt-2 rounded-xl bg-[var(--mint-tint)] p-4">
      <p className="whitespace-pre-wrap">{detail.description || "説明はありません。"}</p>
      <p className="mt-2 text-sm">
        {detail.isAllowed ? "公開" : "非公開"} · 更新日{" "}
        <time dateTime={detail.updatedAt}>{new Date(detail.updatedAt).toLocaleDateString("ja-JP")}</time>
      </p>
      <RepositorySettings detail={detail} {...editProps} />
    </div>
  );
}

export default function OwnedRepositories() {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [revision, setRevision] = useState(0);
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
  }, [revision]);

  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || savingSettings || !items) return;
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
                {items.map(item => (
                  <li key={item.id} className="py-2 wrap-anywhere">
                    <button
                      type="button"
                      className="text-link text-left"
                      disabled={saving || savingSettings}
                      aria-expanded={selectedId === item.id}
                      onClick={() => setSelectedId(selectedId === item.id ? null : item.id)}
                    >
                      {item.name}
                    </button>
                    {selectedId === item.id && (
                      <RepositoryDetail
                        key={revision}
                        id={item.id}
                        saving={savingSettings || saving}
                        setSaving={setSavingSettings}
                        onSaved={() => setRevision(value => value + 1)}
                      />
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p>まだリポジトリがありません。</p>
            )}
          </div>
          <form method="post" onSubmit={create} className="mt-6">
            <label className="field-label" htmlFor="repository-name">新しいリポジトリ名</label>
            <input id="repository-name" className="field-input" name="name" required disabled={saving || savingSettings} />
            {error && <p className="field-error" role="alert">{error}</p>}
            <button className="btn-primary mt-4" type="submit" disabled={saving || savingSettings}>
              {saving ? "作成中…" : "非公開で作成"}
            </button>
          </form>
        </>
      )}
    </section>
  );
}
