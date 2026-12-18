"use client";

import { Suspense, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import AuthShell from "../_components/AuthShell";

type FieldErrors = {
  email?: string;
  password?: string;
};

async function errorCode(res: Response): Promise<string> {
  try {
    const data: unknown = await res.json();
    if (data !== null && typeof data === "object" && "error" in data) {
      const err = (data as { error: unknown }).error;
      if (err !== null && typeof err === "object" && "code" in err) {
        const code = (err as { code: unknown }).code;
        return typeof code === "string" ? code : "";
      }
    }
  } catch {
    // Non-JSON error body: fall through to the generic message.
  }
  return "";
}

function messageForCode(code: string): string {
  switch (code) {
    case "INVALID_CREDENTIALS":
      return "メールアドレスまたはパスワードが正しくありません。";
    case "TOO_MANY_ATTEMPTS":
      return "ログイン試行の回数が上限に達しました。しばらく時間をおいてからもう一度お試しください。";
    case "INVALID_INPUT":
      return "入力内容を確認してください。";
    case "ORIGIN_NOT_ALLOWED":
      return "この画面からログインできませんでした。";
    default:
      return "ログイン処理でエラーが発生しました。しばらくしてからもう一度お試しください。";
  }
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const justRegistered = searchParams.get("registered") === "1";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  function clearField(key: keyof FieldErrors) {
    setFieldErrors((prev) =>
      prev[key] ? { ...prev, [key]: undefined } : prev,
    );
    setFormError("");
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current) return;

    const errors: FieldErrors = {};
    if (!email.trim()) {
      errors.email = "メールアドレスを入力してください。";
    }
    if (!password) {
      errors.password = "パスワードを入力してください。";
    }
    setFieldErrors(errors);
    const firstInvalid = errors.email
      ? "email"
      : errors.password
        ? "password"
        : null;
    if (firstInvalid) {
      setFormError("");
      document.getElementById(firstInvalid)?.focus();
      return;
    }

    setFormError("");
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password }),
        // The session cookie stays in the browser; nothing is copied to
        // web storage.
        credentials: "same-origin",
      });
      if (res.ok) {
        router.push("/");
        return;
      }
      setFormError(messageForCode(await errorCode(res)));
    } catch {
      setFormError(
        "ネットワークに接続できませんでした。通信状態を確認してもう一度お試しください。",
      );
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="ログイン"
      description="登録したメールアドレスとパスワードでログインしてください。"
    >
      {justRegistered ? (
        <p className="notice-success mt-6" role="status">
          登録が完了しました。ログインしてください。
        </p>
      ) : null}

      <form
        method="post"
        className="mt-8 flex flex-col gap-5"
        noValidate
        aria-busy={submitting}
        onSubmit={onSubmit}
      >
        {formError ? (
          <p className="alert-error" role="alert">
            {formError}
          </p>
        ) : null}

        <div>
          <label className="field-label" htmlFor="email">
            メールアドレス
          </label>
          <input
            id="email"
            name="email"
            className="field-input"
            type="email"
            autoComplete="email"
            autoFocus
            value={email}
            aria-invalid={fieldErrors.email ? true : undefined}
            aria-describedby={fieldErrors.email ? "email-error" : undefined}
            onChange={(event) => {
              setEmail(event.target.value);
              clearField("email");
            }}
          />
          {fieldErrors.email ? (
            <p className="field-error" id="email-error">
              {fieldErrors.email}
            </p>
          ) : null}
        </div>

        <div>
          <label className="field-label" htmlFor="password">
            パスワード
          </label>
          <input
            id="password"
            name="password"
            className="field-input"
            type="password"
            autoComplete="current-password"
            value={password}
            aria-invalid={fieldErrors.password ? true : undefined}
            aria-describedby={
              fieldErrors.password ? "password-error" : undefined
            }
            onChange={(event) => {
              setPassword(event.target.value);
              clearField("password");
            }}
          />
          {fieldErrors.password ? (
            <p className="field-error" id="password-error">
              {fieldErrors.password}
            </p>
          ) : null}
        </div>

        <button
          type="submit"
          className="btn-primary mt-1"
          disabled={submitting}
        >
          {submitting ? "ログイン中…" : "ログイン"}
        </button>
      </form>

      <p className="mt-8">
        アカウントをお持ちでない方は{" "}
        <Link className="text-link" href="/register">
          新規登録
        </Link>
        へお進みください。
      </p>
    </AuthShell>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <AuthShell title="ログイン">
          <p className="mt-8" role="status">
            読み込み中です。
          </p>
        </AuthShell>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
