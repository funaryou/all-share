"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

type User = { id: number; userName: string; userProfile: string };

const NAME_MAX_CHARS = 64;
const PROFILE_MAX_CHARS = 500;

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

export default function ProfileEditForm({ user }: { user: User }) {
  const router = useRouter();
  const [userName, setUserName] = useState(user.userName);
  const [userProfile, setUserProfile] = useState(user.userProfile);
  const [fieldErrors, setFieldErrors] = useState<{
    userName?: string;
    userProfile?: string;
  }>({});
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingRef.current) return;

    const name = userName.trim();
    const profile = userProfile.trim();
    const errors: typeof fieldErrors = {};
    if (!name) {
      errors.userName = "名前を入力してください。";
    } else if ([...name].length > NAME_MAX_CHARS) {
      errors.userName = `名前は${NAME_MAX_CHARS}文字以内で入力してください。`;
    }
    if ([...profile].length > PROFILE_MAX_CHARS) {
      errors.userProfile = `自己紹介は${PROFILE_MAX_CHARS}文字以内で入力してください。`;
    }
    setFieldErrors(errors);
    if (errors.userName || errors.userProfile) {
      setFormError("");
      document
        .getElementById(errors.userName ? "user-name" : "user-profile")
        ?.focus();
      return;
    }

    savingRef.current = true;
    setSaving(true);
    setFormError("");
    try {
      const res = await fetch("/api/users/me", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userName: name, userProfile: profile }),
        credentials: "same-origin",
      });
      if (res.status === 401) {
        router.push("/login");
        return;
      }
      if (!res.ok) {
        const code = await errorCode(res);
        setFormError(
          code === "INVALID_INPUT"
            ? "入力内容を確認してください。"
            : "保存できませんでした。しばらくしてからもう一度お試しください。",
        );
        return;
      }
      router.push(`/users/${user.id}`);
      router.refresh();
    } catch {
      setFormError(
        "ネットワークに接続できませんでした。通信状態を確認してもう一度お試しください。",
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <form
      method="post"
      className="mt-8 flex flex-col gap-5"
      noValidate
      aria-busy={saving}
      onSubmit={onSubmit}
    >
      {formError ? (
        <p className="alert-error" role="alert">
          {formError}
        </p>
      ) : null}

      <div>
        <label className="field-label" htmlFor="user-name">
          名前
        </label>
        <input
          id="user-name"
          name="userName"
          className="field-input"
          autoComplete="nickname"
          maxLength={NAME_MAX_CHARS}
          value={userName}
          aria-invalid={fieldErrors.userName ? true : undefined}
          aria-describedby={fieldErrors.userName ? "user-name-error" : undefined}
          onChange={(event) => {
            setUserName(event.target.value);
            setFieldErrors((prev) =>
              prev.userName ? { ...prev, userName: undefined } : prev,
            );
            setFormError("");
          }}
        />
        {fieldErrors.userName ? (
          <p className="field-error" id="user-name-error">
            {fieldErrors.userName}
          </p>
        ) : null}
      </div>

      <div>
        <label className="field-label" htmlFor="user-profile">
          自己紹介
        </label>
        <textarea
          id="user-profile"
          name="userProfile"
          className="field-input"
          rows={6}
          maxLength={PROFILE_MAX_CHARS}
          value={userProfile}
          aria-invalid={fieldErrors.userProfile ? true : undefined}
          aria-describedby={
            fieldErrors.userProfile ? "user-profile-error" : "user-profile-hint"
          }
          onChange={(event) => {
            setUserProfile(event.target.value);
            setFieldErrors((prev) =>
              prev.userProfile ? { ...prev, userProfile: undefined } : prev,
            );
            setFormError("");
          }}
        />
        <p className="field-hint" id="user-profile-hint">
          {[...userProfile.trim()].length} / {PROFILE_MAX_CHARS}文字
        </p>
        {fieldErrors.userProfile ? (
          <p className="field-error" id="user-profile-error">
            {fieldErrors.userProfile}
          </p>
        ) : null}
      </div>

      <button type="submit" className="btn-primary mt-1" disabled={saving}>
        {saving ? "保存中…" : "保存"}
      </button>
      <Link href={`/users/${user.id}`} className="text-link">
        プロフィールへ戻る
      </Link>
    </form>
  );
}
