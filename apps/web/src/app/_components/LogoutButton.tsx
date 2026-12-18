"use client";

import { useRef, useState } from "react";

export default function LogoutButton() {
  const [logoutError, setLogoutError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const loggingOutRef = useRef(false);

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
        // Full navigation replacing the current history entry: the protected
        // page must not reappear from the back button or router cache.
        window.location.replace("/login");
        return;
      }
      setLogoutError(
        "ログアウト処理でエラーが発生しました。もう一度お試しください。",
      );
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
    <>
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
    </>
  );
}
