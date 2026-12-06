import { useQuery } from "@tanstack/react-query";
import { Download, Monitor, RefreshCw, ShieldCheck, Wifi, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";

export default function AuraWindows() {
  const { data, isLoading, isFetching, error, refetch } = useQuery<{ appConnected: boolean }>({
    queryKey: ["/api/labels/status"],
    refetchInterval: 10000,
  });

  const connected = Boolean(data?.appConnected);

  return (
    <main className="min-h-screen bg-zinc-950 text-white px-4 py-10 md:px-8">
      <div className="mx-auto max-w-4xl space-y-8">
        <header className="space-y-3">
          <div className="flex items-center gap-3 text-cyan-300">
            <Monitor className="h-7 w-7" />
            <span className="text-xs font-black uppercase tracking-[0.28em]">Aura System · Windows Gateway</span>
          </div>
          <h1 className="text-3xl font-black tracking-tight md:text-5xl">Conexão com o Windows</h1>
          <p className="max-w-2xl text-sm leading-6 text-zinc-400 md:text-base">
            O AuraPrinter conecta o sistema em nuvem ao computador Windows para impressão de etiquetas.
            Mantenha o aplicativo aberto no computador que está ligado à impressora.
          </p>
        </header>

        <section className="rounded-3xl border border-white/10 bg-white/[0.04] p-6 md:p-8">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              <div className={`flex h-14 w-14 items-center justify-center rounded-2xl ${connected ? "bg-emerald-500/10 text-emerald-400" : "bg-amber-500/10 text-amber-300"}`}>
                {connected ? <Wifi className="h-7 w-7" /> : <WifiOff className="h-7 w-7" />}
              </div>
              <div>
                <p className="text-xs font-bold uppercase tracking-widest text-zinc-500">Estado do agente</p>
                <p className="mt-1 text-xl font-black">
                  {isLoading ? "Verificando conexão..." : error ? "Não foi possível verificar" : connected ? "Conectado" : "Desconectado"}
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  {connected ? "O servidor detectou o agente Windows." : "Nenhum agente Windows está conectado neste momento."}
                </p>
              </div>
            </div>
            <Button variant="outline" onClick={() => refetch()} disabled={isFetching} className="gap-2">
              <RefreshCw className={`h-4 w-4 ${isFetching ? "animate-spin" : ""}`} />
              Atualizar conexão
            </Button>
          </div>

          <div className="mt-8 flex flex-col gap-3 border-t border-white/10 pt-6 sm:flex-row">
            <Button onClick={() => window.open("/api/download/app", "_blank")} className="gap-2">
              <Download className="h-4 w-4" />
              Baixar AuraPrinter para Windows
            </Button>
          </div>
        </section>

        <section className="rounded-2xl border border-cyan-400/15 bg-cyan-400/[0.04] p-5">
          <div className="flex items-start gap-3">
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-cyan-300" />
            <div className="space-y-1">
              <p className="text-sm font-bold text-white">Execução local protegida</p>
              <p className="text-sm leading-6 text-zinc-400">
                Por segurança, o painel em nuvem não navega pelo sistema de arquivos do servidor nem executa
                arquivos arbitrários. A comunicação com impressoras e periféricos acontece pelo AuraPrinter
                instalado e executado no Windows local.
              </p>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
