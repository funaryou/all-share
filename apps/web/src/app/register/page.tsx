"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AuthShell from "../_components/AuthShell";

type FieldErrors = {
  user?: string;
  email?: string;
  password?: string;
  checkPassword?: string;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
    case "PASSWORD_MISMATCH":
      return "パスワードと確認用パスワードが一致しません。";
    case "INVALID_INPUT":
      return "入力内容を確認してください。";
    case "EMAIL_ALREADY_REGISTERED":
      return "このメールアドレスは既に登録されています。ログインをお試しください。";
    case "IDEMPOTENCY_KEY_REUSED":
      return "登録内容が前回の送信と一致しませんでした。入力内容を確認して、もう一度お試しください。";
    case "INVALID_IDEMPOTENCY_KEY":
      return "登録を処理できませんでした。もう一度お試しください。";
    case "ORIGIN_NOT_ALLOWED":
      return "この画面から登録できませんでした。";
    case "PAYLOAD_TOO_LARGE":
      return "入力内容が大きすぎます。入力を確認してください。";
    default:
      return "登録処理でエラーが発生しました。しばらくしてからもう一度お試しください。";
  }
}

export default function RegisterPage() {
  const router = useRouter();
  const [user, setUser] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [checkPassword, setCheckPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  // Idempotency-Key is minted once per distinct input set: resending the
  // same input reuses the key, editing any input mints a new one.
  const idempotencyRef = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );

  function clearField(key: keyof FieldErrors) {
    setFieldErrors((prev) =>
      prev[key] ? { ...prev, [key]: undefined } : prev,
    );
    setFormError("");
  }

  function keyFor(payload: {
    user: string;
    email: string;
    password: string;
    checkPassword: string;
  }): string {
    const fingerprint = JSON.stringify(payload);
    if (
      !idempotencyRef.current ||
      idempotencyRef.current.fingerprint !== fingerprint
    ) {
      idempotencyRef.current = { fingerprint, key: crypto.randomUUID() };
    }
    return idempotencyRef.current.key;
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current) return;

    const name = user.trim();
    const trimmedEmail = email.trim();
    const errors: FieldErrors = {};
    const nameLength = [...name].length;
    if (nameLength < 1 || nameLength > 64) {
      errors.user = "名前は1文字以上、64文字以内で入力してください。";
    }
    if (!trimmedEmail) {
      errors.email = "メールアドレスを入力してください。";
    } else if (
      [...trimmedEmail].length > 254 ||
      !EMAIL_RE.test(trimmedEmail)
    ) {
      errors.email = "メールアドレスの形式が正しくありません。";
    }
    const passwordLength = [...password].length;
    if (passwordLength < 15 || passwordLength > 128) {
      errors.password =
        "パスワードは15文字以上、128文字以内で入力してください。";
    }
    if (checkPassword !== password) {
      errors.checkPassword = "確認用パスワードが一致しません。";
    }
    setFieldErrors(errors);
    const firstInvalid = errors.user
      ? "user"
      : errors.email
        ? "email"
        : errors.password
          ? "password"
          : errors.checkPassword
            ? "checkPassword"
            : null;
    if (firstInvalid) {
      setFormError("");
      document.getElementById(firstInvalid)?.focus();
      return;
    }

    setFormError("");
    const payload = {
      user: name,
      email: trimmedEmail,
      password,
      checkPassword,
    };
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // The API compares the normalized (trimmed, lowercased) email.
          "Idempotency-Key": keyFor({
            ...payload,
            email: trimmedEmail.toLowerCase(),
          }),
        },
        body: JSON.stringify(payload),
        credentials: "same-origin",
      });
      if (res.ok) {
        // Registration issues no session cookie; guide to an explicit login.
        router.push("/login?registered=1");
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
      title="新規登録"
      description="名前、メールアドレス、パスワードを入力してアカウントを作成してください。"
    >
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
          <label className="field-label" htmlFor="user">
            名前
          </label>
          <input
            id="user"
            name="user"
            className="field-input"
            type="text"
            autoComplete="name"
            autoFocus
            value={user}
            aria-invalid={fieldErrors.user ? true : undefined}
            aria-describedby={fieldErrors.user ? "user-error" : undefined}
            onChange={(event) => {
              setUser(event.target.value);
              clearField("user");
            }}
          />
          {fieldErrors.user ? (
            <p className="field-error" id="user-error">
              {fieldErrors.user}
            </p>
          ) : null}
        </div>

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
            autoComplete="new-password"
            value={password}
            aria-invalid={fieldErrors.password ? true : undefined}
            aria-describedby={
              fieldErrors.password
                ? "password-hint password-error"
                : "password-hint"
            }
            onChange={(event) => {
              setPassword(event.target.value);
              clearField("password");
            }}
          />
          <p className="field-hint" id="password-hint">
            15文字以上、128文字以内で入力してください。
          </p>
          {fieldErrors.password ? (
            <p className="field-error" id="password-error">
              {fieldErrors.password}
            </p>
          ) : null}
        </div>

        <div>
          <label className="field-label" htmlFor="checkPassword">
            確認用パスワード
          </label>
          <input
            id="checkPassword"
            name="checkPassword"
            className="field-input"
            type="password"
            autoComplete="new-password"
            value={checkPassword}
            aria-invalid={fieldErrors.checkPassword ? true : undefined}
            aria-describedby={
              fieldErrors.checkPassword ? "checkPassword-error" : undefined
            }
            onChange={(event) => {
              setCheckPassword(event.target.value);
              clearField("checkPassword");
            }}
          />
          {fieldErrors.checkPassword ? (
            <p className="field-error" id="checkPassword-error">
              {fieldErrors.checkPassword}
            </p>
          ) : null}
        </div>

        <button
          type="submit"
          className="btn-primary mt-1"
          disabled={submitting}
        >
          {submitting ? "登録中…" : "アカウントを作成"}
        </button>
      </form>

      <p className="mt-8">
        既にアカウントをお持ちの方は{" "}
        <Link className="text-link" href="/login">
          ログイン
        </Link>
        へお進みください。
      </p>
    </AuthShell>
  );
}
