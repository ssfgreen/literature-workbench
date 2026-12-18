import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { SIGNED_OUT_EVENT, signInUrl } from "../utils/signedOut";

/** Shown over everything (in document.body, so focus mode, which makes #root inert, does not hide it) once the sign-in has expired: notes and highlights wait on this device until then. */
export const SignedOutBanner: React.FC = () => {
  const [out, setOut] = useState(false);
  useEffect(() => {
    const on = () => setOut(true);
    window.addEventListener(SIGNED_OUT_EVENT, on);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, on);
  }, []);
  if (!out) return null;
  return createPortal(
    <div className="signed-out-banner" role="alert">
      <span>Your sign-in has expired. Unsaved notes and highlights are kept on this device until you sign in again.</span>
      <a className="signed-out-link" href={signInUrl()}>
        Sign in
      </a>
    </div>,
    document.body
  );
};
