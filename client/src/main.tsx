import { createRoot } from "react-dom/client";
import "./index.css";
import { installAuraRuntimeMonitor } from "./lib/runtimeMonitor";
import { installAuraWebMCP } from "./lib/webmcp";

installAuraRuntimeMonitor();

// Expose structured Aura operations to WebMCP-capable browsers/agents.
// The bridge uses the current browser session; credentials are never passed to WebMCP.
void installAuraWebMCP().then((cleanup) => {
  window.addEventListener("pagehide", cleanup, { once: true });
}).catch((error) => {
  console.warn("WebMCP do Aura não pôde ser instalado:", error);
});

// Executa o failover entre os dois endereços oficiais quando o Render suspende
// o serviço de origem. O marcador evita alternância infinita se ambos falharem.
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    const message = event.data;
    if (
      message?.type !== "AURA_AUTOMATIC_FAILOVER" ||
      typeof message.target !== "string"
    ) return;

    try {
      const target = new URL(message.target);
      if (target.protocol !== "https:") return;
      target.pathname = window.location.pathname;
      target.search = window.location.search;
      target.hash = window.location.hash;
      target.searchParams.set(message.marker || "__aura_failover", "1");
      if (target.origin !== window.location.origin) {
        window.location.replace(target.toString());
      }
    } catch (error) {
      console.error("Falha ao executar o failover automático do Aura:", error);
    }
  });
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((error) => {
      console.error("Falha ao registrar o Service Worker do Aurora Agent:", error);
    });
  });
}

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Elemento #root não encontrado");
}

const root = createRoot(rootElement);

// Carregamos a aplicação só depois de instalar o monitor para capturar
// também erros/logs ocorridos durante a avaliação inicial dos módulos React.
void Promise.all([
  import("./App"),
  import("./lib/AuraRuntimeErrorBoundary"),
])
  .then(([appModule, boundaryModule]) => {
    const App = appModule.default;
    const { AuraRuntimeErrorBoundary } = boundaryModule;

    root.render(
      <AuraRuntimeErrorBoundary>
        <App />
      </AuraRuntimeErrorBoundary>,
    );
  })
  .catch((error) => {
    console.error("Falha ao carregar os módulos principais do Aura System:", error);
    throw error;
  });
