import { Auth0Provider } from "@auth0/auth0-react";
import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { config } from "./config";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Auth0Provider
      domain={config.auth0Domain}
      clientId={config.auth0ClientId}
      authorizationParams={{ redirect_uri: window.location.origin, audience: config.auth0Audience }}
      cacheLocation="memory"
      useRefreshTokens
    >
      <App />
    </Auth0Provider>
  </React.StrictMode>,
);
