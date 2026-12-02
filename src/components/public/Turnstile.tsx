"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id?: string) => void;
  remove: (id?: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = SCRIPT_SRC;
      s.async = true;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => {
        scriptPromise = null;
        reject(new Error("turnstile_load_failed"));
      };
      document.head.appendChild(s);
    });
  }
  return scriptPromise;
}

export type TurnstileHandle = { reset: () => void };

/** Cloudflare widget sizes: normal is 300x65, compact is 150x140, flexible fills the container (min 300px). */
export type TurnstileSize = "normal" | "compact" | "flexible";

/**
 * Cloudflare Turnstile widget. Rendered only when a site key is configured. The server
 * decides on the secret alone, in every environment: with a secret configured it requires a
 * valid token (a form without a site key then fails verification), and without one it skips
 * verification.
 */
export const Turnstile = forwardRef<
  TurnstileHandle,
  {
    siteKey: string;
    action: "book" | "reschedule" | "cancel" | "lookup";
    language: string;
    size?: TurnstileSize;
    onToken: (t: string | null) => void;
  }
>(
  function Turnstile({ siteKey, action, language, size = "normal", onToken }, ref) {
    const el = useRef<HTMLDivElement>(null);
    const widget = useRef<string | null>(null);
    const tokenCb = useRef(onToken);
    useEffect(() => {
      tokenCb.current = onToken;
    }, [onToken]);

    useImperativeHandle(ref, () => ({
      reset: () => {
        tokenCb.current(null);
        if (widget.current) window.turnstile?.reset(widget.current);
      },
    }));

    useEffect(() => {
      let cancelled = false;
      loadScript()
        .then(() => {
          if (cancelled || !el.current || !window.turnstile) return;
          widget.current = window.turnstile.render(el.current, {
            sitekey: siteKey,
            action,
            language,
            size,
            callback: (token: string) => tokenCb.current(token),
            "expired-callback": () => tokenCb.current(null),
            "error-callback": () => tokenCb.current(null),
          });
        })
        .catch(() => tokenCb.current(null));
      return () => {
        cancelled = true;
        if (widget.current) window.turnstile?.remove(widget.current);
        widget.current = null;
      };
    }, [siteKey, action, language, size]);

    return <div ref={el} className={size === "compact" ? "min-h-[140px]" : "min-h-[65px]"} />;
  },
);
