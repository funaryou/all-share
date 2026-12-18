"use client";

export default function RetryButton() {
  return (
    <button
      type="button"
      className="btn-secondary mt-6"
      onClick={() => window.location.reload()}
    >
      再読み込み
    </button>
  );
}
