import { createRoot } from "react-dom/client";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setAuthTokenGetter, setBaseUrl } from "@workspace/api-client-react";
import { getStoredApiKey } from "./lib/auth";
import App from "./App";
import "./index.css";

const apiBase = import.meta.env.VITE_API_BASE_URL;
if (import.meta.env.PROD && apiBase) {
  setBaseUrl(String(apiBase).replace(/\/+$/, ""));
}

setAuthTokenGetter(() => getStoredApiKey());

function handlePossibleAuthError(error: unknown) {
  const errObj = error as { status?: number; message?: string } | null;
  if (
    errObj?.status === 401 ||
    (typeof errObj?.message === "string" && errObj.message.includes("401"))
  ) {
    window.dispatchEvent(new CustomEvent("feedforge:auth-required"));
  }
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: handlePossibleAuthError }),
  mutationCache: new MutationCache({ onError: handlePossibleAuthError }),
  defaultOptions: {
    queries: {
      staleTime: 25_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);
