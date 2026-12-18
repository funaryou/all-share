import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SiteHeader } from "./_components/AuthShell";
import OwnedRepositories from "./_components/OwnedRepositories";
import LogoutButton from "./_components/LogoutButton";
import RetryButton from "./_components/RetryButton";

// T08: home is the protected page. The current user is resolved on the
// server on every request (no-store fetch below), and an unauthenticated
// request never renders the protected view.
export const dynamic = "force-dynamic";

// Only the session cookie names the API can issue may be forwarded:
// the production __Host- name and the loopback-development plain name.
const SESSION_COOKIE_NAMES = [
  "__Host-allshare-session",
  "allshare-session",
] as const;

// Keep aligned with the rewrites in next.config.ts. Server-only fixed
// origin; never derived from the request Host header.
const apiOrigin = (process.env.API_ORIGIN ?? "http://127.0.0.1:8787").replace(
  /\/+$/,
  "",
);

function currentUser(data: unknown): { id: number; userName: string } | null {
  if (data === null || typeof data !== "object" || !("user" in data)) {
    return null;
  }
  const user = (data as { user: unknown }).user;
  if (user === null || typeof user !== "object") return null;
  const {
    id,
    userName,
    iconUrl,
    userProfile,
  } = user as {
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
  return { id, userName };
}

export default async function Home() {
  const cookieStore = await cookies();
  const sessionCookies = SESSION_COOKIE_NAMES.flatMap((name) => {
    const cookie = cookieStore.get(name);
    // cookies() values may already be decoded; re-encode so a cookie value
    // cannot inject header delimiters (";" or ",") into the Cookie header.
    return cookie ? [`${name}=${encodeURIComponent(cookie.value)}`] : [];
  });

  // No session cookie at all is equivalent to the API's 401; there is no
  // user to verify, so skip the API call. A present cookie (even an invalid
  // one) is always verified by the API below.
  if (sessionCookies.length === 0) {
    redirect("/login");
  }

  let response: Response | null = null;
  try {
    response = await fetch(`${apiOrigin}/api/auth/me`, {
      headers: { Cookie: sessionCookies.join("; ") },
      cache: "no-store",
      // Never follow a redirect: a fixed-origin response must not carry the
      // session cookie to a host outside that origin.
      redirect: "error",
    });
  } catch {
    response = null;
  }

  if (response?.status === 401) {
    redirect("/login");
  }

  let current: { id: number; userName: string } | null = null;
  if (response?.ok) {
    const data: unknown = await response.json().catch(() => null);
    current = currentUser(data);
  }

  return (
    <div className="page-shell">
      <SiteHeader />
      <main className="home-main">
        <h1 className="auth-title">ホーム</h1>

        {current !== null ? (
          <section className="home-card" aria-labelledby="current-user">
            <p className="text-sm text-[var(--muted)]">ログイン中のユーザー</p>
            <p id="current-user" className="mt-2 text-2xl font-bold text-[var(--navy)]">
              {current.userName}
            </p>
            <Link href={`/users/${current.id}`} className="text-link mt-4 inline-block">
              プロフィールを見る
            </Link>
            <LogoutButton />
          </section>
        ) : (
          <section className="home-card" aria-labelledby="error-heading">
            <h2 id="error-heading" className="text-lg font-bold text-[var(--navy)]">
              本人情報を取得できませんでした
            </h2>
            <p className="alert-error mt-4" role="alert">
              ネットワークに接続できないか、サーバーでエラーが発生しました。通信状態を確認して、ページを再読み込みしてください。
            </p>
            <RetryButton />
          </section>
        )}
        {current !== null && <OwnedRepositories />}
      </main>
    </div>
  );
}
