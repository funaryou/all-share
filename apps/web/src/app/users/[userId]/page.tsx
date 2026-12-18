import Link from "next/link";
import { cookies } from "next/headers";
import { SiteHeader } from "../../_components/AuthShell";
import RetryButton from "../../_components/RetryButton";

// T41a: public profile display. The edit entry appears only when the
// authenticated viewer is the profile owner; editing itself lives in
// /settings/profile and is always scoped to the session user by the API.
export const dynamic = "force-dynamic";

const SESSION_COOKIE_NAMES = [
  "__Host-allshare-session",
  "allshare-session",
] as const;

const apiOrigin = (process.env.API_ORIGIN ?? "http://127.0.0.1:8787").replace(
  /\/+$/,
  "",
);

type Profile = { id: number; userName: string; userProfile: string };

function parseUser(data: unknown): Profile | null {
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

async function sessionCookieHeader(): Promise<string | null> {
  const cookieStore = await cookies();
  const pairs = SESSION_COOKIE_NAMES.flatMap((name) => {
    const cookie = cookieStore.get(name);
    return cookie ? [`${name}=${encodeURIComponent(cookie.value)}`] : [];
  });
  return pairs.length ? pairs.join("; ") : null;
}

export default async function UserProfilePage({
  params,
}: {
  params: Promise<{ userId: string }>;
}) {
  const { userId } = await params;
  const cookieHeader = await sessionCookieHeader();

  let response: Response | null = null;
  try {
    response = await fetch(`${apiOrigin}/api/users/${encodeURIComponent(userId)}`, {
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    response = null;
  }

  let profile: Profile | null = null;
  if (response?.ok) {
    const data: unknown = await response.json().catch(() => null);
    profile = parseUser(data);
  }
  const notFound = response?.status === 404;

  // Self check is best-effort: an expired session still shows the public profile.
  let isSelf = false;
  if (profile && cookieHeader) {
    try {
      const me = await fetch(`${apiOrigin}/api/auth/me`, {
        headers: { Cookie: cookieHeader },
        cache: "no-store",
        redirect: "error",
      });
      if (me.ok) {
        const data: unknown = await me.json().catch(() => null);
        isSelf = parseUser(data)?.id === profile.id;
      }
    } catch {
      isSelf = false;
    }
  }

  return (
    <div className="page-shell">
      <SiteHeader />
      <main className="home-main">
        <h1 className="auth-title">プロフィール</h1>
        {profile ? (
          <section className="home-card" aria-labelledby="profile-name">
            <p className="text-sm text-[var(--muted)]">ユーザーID {profile.id}</p>
            <p
              id="profile-name"
              className="mt-2 text-2xl font-bold text-[var(--navy)] wrap-anywhere"
            >
              {profile.userName}
            </p>
            <p className="mt-4 whitespace-pre-wrap wrap-anywhere">
              {profile.userProfile || "自己紹介はまだありません。"}
            </p>
            {isSelf ? (
              <Link
                href="/settings/profile"
                className="text-link mt-6 inline-block"
              >
                プロフィールを編集
              </Link>
            ) : null}
          </section>
        ) : notFound ? (
          <section className="home-card" aria-labelledby="not-found-heading">
            <h2 id="not-found-heading" className="text-lg font-bold text-[var(--navy)]">
              ユーザーが見つかりません
            </h2>
            <p className="mt-4">
              このユーザーは存在しないか、削除されています。
            </p>
            <Link href="/" className="text-link mt-6 inline-block">
              ホームへ戻る
            </Link>
          </section>
        ) : (
          <section className="home-card" aria-labelledby="error-heading">
            <h2 id="error-heading" className="text-lg font-bold text-[var(--navy)]">
              プロフィールを取得できませんでした
            </h2>
            <p className="alert-error mt-4" role="alert">
              ネットワークに接続できないか、サーバーでエラーが発生しました。通信状態を確認して、ページを再読み込みしてください。
            </p>
            <RetryButton />
          </section>
        )}
      </main>
    </div>
  );
}
