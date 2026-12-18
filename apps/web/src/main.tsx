import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { SignedOutBanner } from "./components/SignedOutBanner";
import "./styles.css";
import { forgetLegacySyncPasscode } from "./utils/syncAuth";
import { askToKeepStorage, watchForSignOut } from "./utils/signedOut";

// Older builds saved the sync passcode in plain text; writes now ride on an HttpOnly cookie.
forgetLegacySyncPasscode();
watchForSignOut();
askToKeepStorage();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
    <SignedOutBanner />
  </React.StrictMode>
);
