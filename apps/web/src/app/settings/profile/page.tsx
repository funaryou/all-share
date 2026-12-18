import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import AuthShell from "../../_components/AuthShell";
import ProfileEditForm from "../../_components/ProfileEditForm";
import RetryButton from "../../_components/RetryButton";

// T41a: self edit screen. The API always scopes the update to the session
// user, so this page only needs to prove a session exists before rendering.
export const dynamic = "force-dynamic";

const SESSION_COOKIE_NAMES = [
  "__Host-allshare-session",
  "allshare-session",
] as const;

const apiOrigin = (process.env.API_ORIGIN ?? "http://127.0.0.1:8787").replace(
  /\/+$/,
  "",
);

type User = { id: number; userName: string; userProfile: string };

function parseUser(data: unknown): User | null {
  if (data === null || typeof data !== "object" || !("user" in data)) {
    return null;
  }
  const user = (data as { user: unknown }).user;
  if (user === null || typeof user !== "object") return null;
  const { id, userName, iconUrl, userProfile } = user as {
    id?: unknown;
    userName?: unknown;
    iconUrl?: unknown;
    userProfile?: unknown;
  };
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }
  if (typeof userName !== "string" || userName === "") return null;
  if (typeof iconUrl !== "string" || typeof userProfile !== "string") {
    return null;
  }
  return { id, userName, userProfile };
}

export default async function ProfileSettingsPage() {
  const cookieStore = await cookies();
  const sessionCookies = SESSION_COOKIE_NAMES.flatMap((name) => {
    const cookie = cookieStore.get(name);
    return cookie ? [`${name}=${encodeURIComponent(cookie.value)}`] : [];
  });
  if (sessionCookies.length === 0) {
    redirect("/login");
  }

  let response: Response | null = null;
  try {
    response = await fetch(`${apiOrigin}/api/auth/me`, {
      headers: { Cookie: sessionCookies.join("; ") },
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    response = null;
  }

  if (response?.status === 401) {
    redirect("/login");
  }

  let user: User | null = null;
  if (response?.ok) {
    const data: unknown = await response.json().catch(() => null);
    user = parseUser(data);
  }

  return (
    <AuthShell
      title="プロフィール編集"
      description="名前と自己紹介を変更できます。アイコンの変更は今後対応します。"
    >
      {user ? (
        <ProfileEditForm user={user} />
      ) : (
        <section className="mt-8" aria-labelledby="profile-error-heading">
          <h2 id="profile-error-heading" className="text-lg font-bold text-[var(--navy)]">
            本人情報を取得できませんでした
          </h2>
          <p className="alert-error mt-4" role="alert">
            ネットワークに接続できないか、サーバーでエラーが発生しました。通信状態を確認して、ページを再読み込みしてください。
          </p>
          <RetryButton />
        </section>
      )}
    </AuthShell>
  );
}
