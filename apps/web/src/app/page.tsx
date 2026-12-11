"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { SiteHeader } from "./_components/AuthShell";

type HomeState =
  | { status: "loading" }
  | { status: "user"; userName: string }
  | { status: "guest"; notice?: string }
  | { status: "error" };

export default function Home() {
  const [state, setState] = useState<HomeState>({ status: "loading" });
  const [logoutError, setLogoutError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const loggingOutRef = useRef(false);

  // T07 shows the current user on the client via /me. Server-side session
  // guards and redirects on reload are T08, so a 401 here only switches
  // the view to the logged-out state.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/auth/me", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (cancelled) return;
        if (res.ok) {
          const data: unknown = await res.json().catch(() => null);
          let userName = "";
          if (data !== null && typeof data === "object" && "user" in data) {
            const user = (data as { user: unknown }).user;
            if (
              user !== null &&
              typeof user === "object" &&
              "userName" in user
            ) {
              const name = (user as { userName: unknown }).userName;
              if (typeof name === "string") userName = name;
            }
          }
          setState(
            userName
              ? { status: "user", userName }
              : { status: "error" },
          );
        } else if (res.status === 401) {
          setState({ status: "guest" });
        } else {
          setState({ status: "error" });
        }
      } catch {
        if (!cancelled) setState({ status: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function logout() {
    if (loggingOutRef.current) return;
    loggingOutRef.current = true;
    setLoggingOut(true);
    setLogoutError("");
    try {
      const res = await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        credentials: "same-origin",
      });
      if (res.ok) {
        setState({ status: "guest", notice: "ログアウトしました。" });
      } else {
        setLogoutError(
          "ログアウト処理でエラーが発生しました。もう一度お試しください。",
        );
      }
    } catch {
      setLogoutError(
        "ネットワークに接続できませんでした。通信状態を確認してもう一度お試しください。",
      );
    } finally {
      loggingOutRef.current = false;
      setLoggingOut(false);
    }
  }

  return (
    <div className="page-shell">
      <SiteHeader />
      <main className="home-main">
        <h1 className="auth-title">ホーム</h1>

        {state.status === "loading" ? (
          <p className="mt-6" role="status" aria-live="polite">
            本人情報を読み込んでいます…
          </p>
        ) : null}

        {state.status === "user" ? (
          <section className="home-card" aria-labelledby="current-user">
            <p className="text-sm text-[var(--muted)]">ログイン中のユーザー</p>
            <p id="current-user" className="mt-2 text-2xl font-bold text-[var(--navy)]">
              {state.userName}
            </p>
            {logoutError ? (
              <p className="alert-error mt-4" role="alert">
                {logoutError}
              </p>
            ) : null}
            <button
              type="button"
              className="btn-secondary mt-6"
              disabled={loggingOut}
              onClick={logout}
            >
              {loggingOut ? "ログアウト中…" : "ログアウト"}
            </button>
          </section>
        ) : null}

        {state.status === "guest" ? (
          <section className="home-card" aria-labelledby="guest-heading">
            <h2 id="guest-heading" className="text-lg font-bold text-[var(--navy)]">
              ログインしていません
            </h2>
            {state.notice ? (
              <p className="notice-success mt-4" role="status">
                {state.notice}
              </p>
            ) : null}
            <p className="mt-3 leading-relaxed">
              続きを利用するにはログインしてください。アカウントがない場合は新規登録からお進みください。
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link className="btn-secondary inline-flex items-center" href="/login">
                ログイン
              </Link>
              <Link className="btn-secondary inline-flex items-center" href="/register">
                新規登録
              </Link>
            </div>
          </section>
        ) : null}

        {state.status === "error" ? (
          <section className="home-card" aria-labelledby="error-heading">
            <h2 id="error-heading" className="text-lg font-bold text-[var(--navy)]">
              本人情報を取得できませんでした
            </h2>
            <p className="alert-error mt-4" role="alert">
              ネットワークに接続できないか、サーバーでエラーが発生しました。通信状態を確認して、ページを再読み込みしてください。
            </p>
            <button
              type="button"
              className="btn-secondary mt-6"
              onClick={() => window.location.reload()}
            >
              再読み込み
            </button>
          </section>
        ) : null}
      </main>
    </div>
  );
}
