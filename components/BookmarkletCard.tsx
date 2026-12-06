"use client";

import { useEffect, useRef, useState } from "react";
import { useIsPhoneOrTablet } from "../hooks/useIsPhoneOrTablet";
import { t, type Locale } from "../lib/interface-strings";

export const BOOKMARKLET_HREF =
  "javascript:void(location.href='stage5-translator://open?url='+encodeURIComponent(location.href))";

interface BookmarkletCardProps {
  locale: Locale;
  variant?: "home" | "downloader";
  className?: string;
}

export function BookmarkletCard({
  locale,
  variant = "home",
  className = "",
}: BookmarkletCardProps) {
  const isPhoneOrTablet = useIsPhoneOrTablet();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const [showClickHint, setShowClickHint] = useState(false);
  const [copied, setCopied] = useState(false);

  // Attach the javascript: href via ref after hydration so React 19 / Next 16
  // never warns on a javascript: attribute while still enabling native browser
  // drag-to-bookmarks-bar in Chrome, Safari, Firefox, Edge, and Arc.
  useEffect(() => {
    const el = linkRef.current;
    if (!el || isPhoneOrTablet) return;
    el.setAttribute("href", BOOKMARKLET_HREF);
  }, [isPhoneOrTablet]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(timer);
  }, [copied]);

  if (isPhoneOrTablet) {
    return null;
  }

  const handleDragButtonClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    setShowClickHint(true);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(BOOKMARKLET_HREF);
      setCopied(true);
    } catch {
      setShowClickHint(true);
    }
  };

  const innerCard = (
    <div
      className={
        variant === "home"
          ? "mx-auto flex w-full max-w-3xl flex-col items-center gap-4 rounded-[22px] border border-[#2A2732] bg-[#1A1820] px-6 py-7 text-center md:px-8"
          : "mx-auto flex w-full max-w-3xl flex-col items-center gap-4 rounded-3xl border border-white/15 bg-white/[0.04] px-6 py-7 text-center md:px-8"
      }
    >
      <div className="text-[12px] font-semibold uppercase tracking-[0.14em] text-[#FFD84D]">
        {t("bookmarkletEyebrow", locale)}
      </div>
      <h3 className="m-0 text-xl font-bold tracking-[-0.02em] text-[#F4F1EA] md:text-2xl">
        {t("bookmarkletTitle", locale)}
      </h3>
      <p className="m-0 max-w-xl text-sm leading-6 text-[#A39FAD]">
        {t("bookmarkletBody", locale)}
      </p>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-3">
        <a
          ref={linkRef}
          href="#bookmarklet"
          draggable
          onClick={handleDragButtonClick}
          className="inline-flex cursor-grab items-center gap-2 rounded-full bg-[#FFD84D] px-5 py-2.5 text-sm font-semibold text-[#111015] shadow-sm transition hover:bg-[#FFE375] active:cursor-grabbing"
          title={t("bookmarkletClickHint", locale)}
        >
          <span aria-hidden="true">⋮⋮</span>
          <span>{t("bookmarkletButtonLabel", locale)}</span>
        </a>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex cursor-pointer items-center rounded-full border border-[#3A3644] bg-[#1F1C26] px-4 py-2.5 text-sm font-semibold text-[#F4F1EA] transition hover:border-[#FFD84D]"
        >
          {copied
            ? t("bookmarkletCopiedLabel", locale)
            : t("bookmarkletCopyLabel", locale)}
        </button>
      </div>
      {showClickHint ? (
        <p
          role="status"
          className="m-0 text-xs font-medium text-[#FFD84D]"
        >
          {t("bookmarkletClickHint", locale)}
        </p>
      ) : null}
    </div>
  );

  if (variant === "home") {
    return (
      <section
        id="bookmarklet"
        className={`scroll-mt-8 border-t border-[#25222C] bg-[#15131A] px-5 pb-16 pt-2 md:px-8 ${className}`}
      >
        {innerCard}
      </section>
    );
  }

  return (
    <section
      id="bookmarklet"
      className={`scroll-mt-8 pb-20 ${className}`}
    >
      {innerCard}
    </section>
  );
}
