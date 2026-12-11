import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import { forgetLegacySyncPasscode } from "./utils/syncAuth";

// Older builds saved the sync passcode in plain text; writes now ride on an HttpOnly cookie.
forgetLegacySyncPasscode();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
